const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;

async function sbFetch(path, options = {}) {
  const res = await fetch(`${SUPABASE_URL}/rest/v1/${path}`, {
    ...options,
    headers: {
      apikey: SUPABASE_KEY,
      Authorization: `Bearer ${SUPABASE_KEY}`,
      'Content-Type': 'application/json',
      Prefer: options.prefer || 'return=representation',
      ...(options.headers || {})
    }
  });
  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Supabase error (${res.status}): ${errText}`);
  }
  const text = await res.text();
  return text ? JSON.parse(text) : null;
}

// Verifikasi token login Supabase dari header Authorization
async function getUserFromToken(req) {
  const authHeader = req.headers.authorization || '';
  const token = authHeader.replace(/^Bearer\s+/i, '').trim();
  if (!token) return null;

  const res = await fetch(`${SUPABASE_URL}/auth/v1/user`, {
    headers: {
      apikey: SUPABASE_KEY,
      Authorization: `Bearer ${token}`
    }
  });
  if (!res.ok) return null;
  return await res.json();
}

export default async function handler(req, res) {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey || !SUPABASE_URL || !SUPABASE_KEY) {
    return res.status(500).json({ error: 'Environment variable di Vercel belum lengkap.' });
  }

  // GET: ambil riwayat chat, memori & todos milik user yang sedang login
  if (req.method === 'GET') {
    const user = await getUserFromToken(req);
    if (!user) return res.status(401).json({ error: 'Sesi habis, silakan login ulang.' });

    try {
      const [todos, memories, recentChats] = await Promise.all([
        sbFetch(`todos?user_id=eq.${user.id}&select=id,task&order=id.asc`),
        sbFetch(`memories?user_id=eq.${user.id}&select=id,fact&order=id.asc`),
        sbFetch(`chats?user_id=eq.${user.id}&select=role,content,created_at&order=id.desc&limit=50`)
      ]);
      return res.status(200).json({
        user: { email: user.email, name: user.user_metadata?.name || user.email.split('@')[0] },
        todos,
        memories,
        chats: recentChats.reverse()
      });
    } catch (err) {
      return res.status(500).json({ error: err.message });
    }
  }

  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const body = req.body || {};

  // === AUTH: Daftar / Login langsung lewat web ===
  if (body.action === 'signup') {
    const { email, password, name } = body;
    if (!email || !password || password.length < 6) {
      return res.status(400).json({ error: 'Email wajib diisi & password minimal 6 karakter.' });
    }
    try {
      const createRes = await fetch(`${SUPABASE_URL}/auth/v1/admin/users`, {
        method: 'POST',
        headers: {
          apikey: SUPABASE_KEY,
          Authorization: `Bearer ${SUPABASE_KEY}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          email,
          password,
          email_confirm: true,
          user_metadata: { name: name || email.split('@')[0] }
        })
      });
      const created = await createRes.json();
      if (!createRes.ok) {
        return res.status(createRes.status).json({ error: created?.msg || created?.message || 'Gagal daftar.' });
      }
      // Langsung login setelah daftar
      const loginRes = await fetch(`${SUPABASE_URL}/auth/v1/token?grant_type=password`, {
        method: 'POST',
        headers: {
          apikey: SUPABASE_KEY,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({ email, password })
      });
      const session = await loginRes.json();
      if (!loginRes.ok) {
        return res.status(loginRes.status).json({ error: session?.error_description || 'Akun dibuat, silakan login manual.' });
      }
      return res.status(200).json({
        token: session.access_token,
        user: { email: session.user.email, name: session.user.user_metadata?.name || name || email.split('@')[0] }
      });
    } catch (err) {
      return res.status(500).json({ error: err.message });
    }
  }

  if (body.action === 'login') {
    const { email, password } = body;
    if (!email || !password) {
      return res.status(400).json({ error: 'Email dan password wajib diisi.' });
    }
    try {
      const loginRes = await fetch(`${SUPABASE_URL}/auth/v1/token?grant_type=password`, {
        method: 'POST',
        headers: {
          apikey: SUPABASE_KEY,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({ email, password })
      });
      const session = await loginRes.json();
      if (!loginRes.ok) {
        return res.status(401).json({ error: session?.error_description || 'Email atau password salah.' });
      }
      return res.status(200).json({
        token: session.access_token,
        user: { email: session.user.email, name: session.user.user_metadata?.name || email.split('@')[0] }
      });
    } catch (err) {
      return res.status(500).json({ error: err.message });
    }
  }

  // === DELETE TODO ===
  if (body.action === 'delete_todo') {
    const user = await getUserFromToken(req);
    if (!user) return res.status(401).json({ error: 'Sesi habis.' });
    try {
      await sbFetch(`todos?id=eq.${parseInt(body.id, 10)}&user_id=eq.${user.id}`, { method: 'DELETE' });
      const todos = await sbFetch(`todos?user_id=eq.${user.id}&select=id,task&order=id.asc`);
      return res.status(200).json({ todos });
    } catch (err) {
      return res.status(500).json({ error: err.message });
    }
  }

  // === CHAT WITH JARVIS ===
  const user = await getUserFromToken(req);
  if (!user) return res.status(401).json({ error: 'Silakan login terlebih dahulu.' });

  const { model, message, os } = body;
  if (!message || typeof message !== 'string') {
    return res.status(400).json({ error: 'Pesan kosong.' });
  }

  const allowedModels = ['gemini-2.5-flash', 'gemini-2.5-pro'];
  const targetModel = allowedModels.includes(model) ? model : 'gemini-2.5-flash';
  const userName = user.user_metadata?.name || 'Daffa';

  try {
    const [recentChats, memories, todos] = await Promise.all([
      sbFetch(`chats?user_id=eq.${user.id}&select=role,content&order=id.desc&limit=18`),
      sbFetch(`memories?user_id=eq.${user.id}&select=fact&order=id.asc`),
      sbFetch(`todos?user_id=eq.${user.id}&select=id,task&order=id.asc`)
    ]);

    const history = recentChats.reverse().map((c) => ({
      role: c.role === 'model' ? 'model' : 'user',
      parts: [{ text: c.content }]
    }));
    history.push({ role: 'user', parts: [{ text: message }] });

    const memoryList = memories.map((m) => `- ${m.fact}`).join('\n') || '(Belum ada memori)';
    const todoList = todos.map((t, i) => `${i}: [id=${t.id}] ${t.task}`).join('\n') || '(Kosong)';

    const systemInstruction = `Kamu adalah J.A.R.V.I.S., asisten AI pribadi milik ${userName}.
Gaya bicara: akrab, hangat, cerdas, tajam, sedikit witty seperti JARVIS di Iron Man tapi tetap pakai Bahasa Indonesia santai dan natural.

Perangkat: ${os || 'Web'}.
Waktu saat ini: ${new Date().toLocaleString('id-ID', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', hour: '2-digit', minute: '2-digit' })} WIB.

Memori jangka panjang tentang ${userName}:
${memoryList}

Daftar To-Do saat ini:
${todoList}

ATURAN OUTPUT:
Balas HANYA dalam JSON valid tanpa markdown \`\`\`:
{
  "reply": "jawaban natural, cerdas, dan fleksibel untuk ${userName}",
  "actions": [
    {
      "type": "open_url" | "open_app" | "add_todo" | "remove_todo" | "timer" | "save_memory",
      "value": "URL / nama app / teks tugas / id angka todo untuk remove_todo / label timer / fakta penting baru untuk save_memory",
      "seconds": 0
    }
  ]
}
Kalau ${userName} menyebut fakta pribadi, proyek, kebiasaan, atau target baru yang layak diingat lintas device, otomatis tambahkan aksi "save_memory".`;

    await sbFetch('chats', {
      method: 'POST',
      body: JSON.stringify({ user_id: user.id, role: 'user', content: message })
    });

    const gemRes = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${targetModel}:generateContent?key=${apiKey}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: systemInstruction }] },
          contents: history,
          generationConfig: {
            responseMimeType: 'application/json',
            temperature: 0.75,
            thinkingConfig: { thinkingBudget: targetModel.includes('pro') ? 4096 : 1024 }
          }
        })
      }
    );

    const gemData = await gemRes.json();
    if (!gemRes.ok) {
      return res.status(gemRes.status).json({ error: gemData?.error?.message || 'Gemini API error' });
    }

    const raw = gemData?.candidates?.[0]?.content?.parts?.[0]?.text || '{}';
    const parsed = JSON.parse(raw);
    const replyText = parsed.reply || 'Siap.';
    const actions = Array.isArray(parsed.actions) ? parsed.actions : [];

    await sbFetch('chats', {
      method: 'POST',
      body: JSON.stringify({ user_id: user.id, role: 'model', content: replyText })
    });

    for (const act of actions) {
      if (act.type === 'save_memory' && act.value) {
        await sbFetch('memories?on_conflict=user_id,fact', {
          method: 'POST',
          prefer: 'resolution=ignore-duplicates',
          body: JSON.stringify({ user_id: user.id, fact: act.value.trim() })
        });
      } else if (act.type === 'add_todo' && act.value) {
        await sbFetch('todos', {
          method: 'POST',
          body: JSON.stringify({ user_id: user.id, task: act.value.trim() })
        });
      } else if (act.type === 'remove_todo' && act.value) {
        const todoId = parseInt(act.value, 10);
        if (!isNaN(todoId)) {
          await sbFetch(`todos?id=eq.${todoId}&user_id=eq.${user.id}`, { method: 'DELETE' });
        }
      }
    }

    const updatedTodos = await sbFetch(`todos?user_id=eq.${user.id}&select=id,task&order=id.asc`);
    return res.status(200).json({
      reply: replyText,
      todos: updatedTodos,
      clientActions: actions.filter((a) => ['open_url', 'open_app', 'timer'].includes(a.type))
    });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
}
