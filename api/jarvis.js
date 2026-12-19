const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;

// Helper ringan buat komunikasi ke Supabase REST API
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

export default async function handler(req, res) {
  const apiKey = process.env.GEMINI_API_KEY;
  const requiredPin = process.env.JARVIS_PIN;

  if (!apiKey || !SUPABASE_URL || !SUPABASE_KEY) {
    return res.status(500).json({ error: 'Env variable (GEMINI_API_KEY / SUPABASE_*) belum lengkap di Vercel.' });
  }

  // Ambil data awal lintas device (riwayat chat, todos, memories)
  if (req.method === 'GET') {
    const pin = req.headers['x-jarvis-pin'];
    if (requiredPin && pin !== requiredPin) {
      return res.status(401).json({ error: 'PIN salah.' });
    }
    try {
      const [todos, memories, recentChats] = await Promise.all([
        sbFetch('todos?select=id,task&order=id.asc'),
        sbFetch('memories?select=id,fact&order=id.asc'),
        sbFetch('chats?select=role,content,created_at&order=id.desc&limit=40')
      ]);
      return res.status(200).json({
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

  const { pin, model, message, os } = req.body || {};
  if (requiredPin && pin !== requiredPin) {
    return res.status(401).json({ error: 'PIN salah atau belum diisi.' });
  }
  if (!message || typeof message !== 'string') {
    return res.status(400).json({ error: 'Pesan kosong.' });
  }

  const allowedModels = ['gemini-2.5-flash', 'gemini-2.5-pro'];
  const targetModel = allowedModels.includes(model) ? model : 'gemini-2.5-flash';

  try {
    // 1. Tarik konteks dari Supabase (16 chat terakhir + semua fakta memori + todos)
    const [recentChats, memories, todos] = await Promise.all([
      sbFetch('chats?select=role,content&order=id.desc&limit=16'),
      sbFetch('memories?select=fact&order=id.asc'),
      sbFetch('todos?select=id,task&order=id.asc')
    ]);

    const history = recentChats.reverse().map((c) => ({
      role: c.role === 'model' ? 'model' : 'user',
      parts: [{ text: c.content }]
    }));
    history.push({ role: 'user', parts: [{ text: message }] });

    const memoryList = memories.map((m) => `- ${m.fact}`).join('\n') || '(Belum ada memori tersimpan)';
    const todoList = todos.map((t, i) => `${i}: [id=${t.id}] ${t.task}`).join('\n') || '(Kosong)';

    const systemInstruction = `Kamu adalah J.A.R.V.I.S., asisten pribadi milik Daffa.
Gaya bicara: akrab kayak teman cerdas, hangat, tajam, logis, to-the-point, Bahasa Indonesia santai.

Perangkat user saat ini: ${os || 'Web'}.
Waktu saat ini: ${new Date().toLocaleString('id-ID', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', hour: '2-digit', minute: '2-digit' })} WIB.

Memori jangka panjang tentang Daffa:
${memoryList}

Daftar To-Do saat ini:
${todoList}

ATURAN OUTPUT:
Balas HANYA dalam JSON valid tanpa markdown \`\`\`:
{
  "reply": "jawaban natural, cerdas, dan fleksibel untuk Daffa",
  "actions": [
    {
      "type": "open_url" | "open_app" | "add_todo" | "remove_todo" | "timer" | "save_memory",
      "value": "URL / nama app / teks tugas / id angka todo untuk remove_todo / label timer / fakta penting baru tentang user untuk save_memory",
      "seconds": 0
    }
  ]
}
Penting: kalau Daffa nyebutin fakta pribadi, target, proyek, atau kebiasaan baru yang layak diingat selamanya, otomatis tambahkan aksi "save_memory".`;

    // 2. Simpan pesan user ke database (permanen)
    await sbFetch('chats', {
      method: 'POST',
      body: JSON.stringify({ role: 'user', content: message })
    });

    // 3. Panggil Gemini API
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
            temperature: 0.7,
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
    const replyText = parsed.reply || 'Siap, Bos.';
    const actions = Array.isArray(parsed.actions) ? parsed.actions : [];

    // 4. Simpan balasan JARVIS ke database (permanen)
    await sbFetch('chats', {
      method: 'POST',
      body: JSON.stringify({ role: 'model', content: replyText })
    });

    // 5. Jalankan aksi database (save_memory, add_todo, remove_todo) di server
    for (const act of actions) {
      if (act.type === 'save_memory' && act.value) {
        await sbFetch('memories?on_conflict=fact', {
          method: 'POST',
          prefer: 'resolution=ignore-duplicates',
          body: JSON.stringify({ fact: act.value.trim() })
        });
      } else if (act.type === 'add_todo' && act.value) {
        await sbFetch('todos', {
          method: 'POST',
          body: JSON.stringify({ task: act.value.trim() })
        });
      } else if (act.type === 'remove_todo' && act.value) {
        const todoId = parseInt(act.value, 10);
        if (!isNaN(todoId)) {
          await sbFetch(`todos?id=eq.${todoId}`, { method: 'DELETE' });
        }
      }
    }

    // 6. Kembalikan balasan + aksi sisi browser (open_url, open_app, timer) + daftar todos terbaru
    const updatedTodos = await sbFetch('todos?select=id,task&order=id.asc');
    return res.status(200).json({
      reply: replyText,
      todos: updatedTodos,
      clientActions: actions.filter((a) => ['open_url', 'open_app', 'timer'].includes(a.type))
    });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
}
