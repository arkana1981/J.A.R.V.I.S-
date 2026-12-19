# J.A.R.V.I.S-

Asisten AI pribadi berbasis web dengan backend serverless Vercel, Gemini API, dan memori permanen lintas device menggunakan Supabase. Mendukung HP (Android/iOS), Mac, Laptop, dan PC.

## Deploy ke Vercel
1. Upload repository ini ke GitHub.
2. Import project di [Vercel](https://vercel.com).
3. Tambahkan **Environment Variables**:
   - `GEMINI_API_KEY`: API key dari Google AI Studio.
   - `JARVIS_PIN`: PIN bebas untuk mengunci akses.
   - `SUPABASE_URL`: Project URL dari Supabase.
   - `SUPABASE_SERVICE_ROLE_KEY`: `service_role` secret key dari Supabase.
4. Klik **Deploy** (atau **Redeploy** jika baru menambahkan env variable).
