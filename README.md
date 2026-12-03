# Тээвэр 🚚

16-р хороолол (Гэгээ-39) → Драгон (Тулга тээш) ачаа тээврийн сайт.

- **Хэрэглэгч**: өнөөдөр, маргааш, нөгөөдрийн аль нь сул/дүүрсэн байгааг **шууд (real-time)** харна.
- **Админ** (`/#admin`): дайвар ачаа ирэх бүрт том **+1** / **−1** товч дарна. 20 хүрэхэд тухайн өдөр «Дүүрсэн» болно.
- **Долоо хоногийн хуваарь**: Даваа, Мягмар, Пүрэв, Баасан — явна; Лхагва — амарна, бараа хүлээн авна; Бямба, Ням — амарна. Админ «Тохиргоо» хэсгээс өөрчилнө.
- Өдрүүд шөнө 00:00-д (Улаанбаатарын цагаар) **автоматаар** солигдоно.
- Өмнөх өдрүүдийн **түүх** хадгалагдана (сараар, Excel/CSV татах боломжтой).

**Технологи:** Node.js + Express, Server-Sent Events (real-time), PostgreSQL. Frontend нь `public/index.html` (HTML/CSS/JS).

---

## 1. Компьютер дээрээ ажиллуулах

```bash
npm install
npm start
```

→ http://localhost:3000 нээнэ. Админ: http://localhost:3000/#admin

`.env` файлд `ADMIN_PASSWORD=Uynga1102` байгаа. `DATABASE_URL` хоосон бол өгөгдөл `data/teewer.json` файлд хадгалагдана (зөвхөн тест хийхэд).

---

## 2. Render дээр байршуулах (үнэгүй)

> ⚠️ **Чухал:** Render-ийн үнэгүй сервер дээрх файл сервер дахин асах бүрт устдаг. Render-ийн үнэгүй Postgres 30 хоногийн дараа устдаг.
> Тиймээс өгөгдлийг **Neon** (үнэгүй Postgres, хугацаа дуусдаггүй) дээр хадгална.

### Алхам 1 — Neon өгөгдлийн сан үүсгэх
1. https://neon.com → Sign up (GitHub-аар нэвтэрч болно)
2. **New Project** → нэр: `teewer`, Region: **Asia Pacific (Singapore)**
3. **Connection string** хуулж авна. Иймэрхүү харагдана:
   `postgresql://user:xxxx@ep-xxx.ap-southeast-1.aws.neon.tech/neondb?sslmode=require`

Хүснэгтүүдийг сервер анх асахдаа өөрөө үүсгэнэ, гараар юу ч хийх шаардлагагүй.

### Алхам 2 — GitHub руу оруулах
```bash
git init
git add .
git commit -m "Тээвэр"
git branch -M main
git remote add origin https://github.com/ТАНЫ_НЭР/teewer.git
git push -u origin main
```
`.env` файл `.gitignore`-д орсон тул нууц үг GitHub руу орохгүй.

### Алхам 3 — Render
1. https://render.com → **New +** → **Blueprint** → GitHub repo-гоо сонгоно (`render.yaml`-ийг өөрөө уншина)
2. Дараах 2 утгыг асууна:
   - `ADMIN_PASSWORD` = `Uynga1102`
   - `DATABASE_URL` = Neon-оос хуулсан connection string
3. **Apply** → 2–3 минутын дараа `https://teewer-xxxx.onrender.com` хаяг гарна. Ингээд бэлэн боллоо.

*(Blueprint ашиглахгүй бол: New + → Web Service → Build: `npm install`, Start: `npm start`, Environment дээр `ADMIN_PASSWORD`, `DATABASE_URL`, `SESSION_SECRET` (дурын урт үг) нэмнэ.)*

### Нууц үг солих
Render → teewer → **Environment** → `ADMIN_PASSWORD` утгыг солиод Save дарна. Сервер дахин асахад хуучин нууц үгээр нэвтэрсэн бүх төхөөрөмж автоматаар гарна.

---

## Анхаарах зүйл (үнэгүй багц)

- Render-ийн үнэгүй сервер **15 минут хэн ч ороогүй бол унтдаг**. Дараагийн хүн ороход **~1 минут** ачаална (сайт дээр «Сервер асаж байна…» гэж харагдана). Үүнийг арилгах бол Render-ийн **Starter ($7/сар)** багц руу шилжинэ.
- Энэ нь ердийн хэрэглээнд хангалттай. Хүмүүс олноор хэрэглээд ирэхээр төлбөртэй багц руу шилжихийг зөвлөж байна.

## Файлын бүтэц

```
server.js         Express сервер, API, real-time (SSE), админ нэвтрэлт
store.js          Өгөгдөл: PostgreSQL (DATABASE_URL) эсвэл JSON файл
public/index.html Сайт (хэрэглэгч + админ)
render.yaml       Render Blueprint тохиргоо
```

## API

| Method | Зам | Тайлбар |
|---|---|---|
| GET | `/api/state` | 3 өдрийн төлөв (нийтэд нээлттэй) |
| GET | `/api/stream` | Real-time (SSE) |
| POST | `/api/login` | `{password}` → `{token}` (30 хоног хүчинтэй) |
| GET | `/api/admin/state` | Админ: 3 өдөр, бүртгэлтэй нь |
| POST | `/api/admin/entries` | `{date, n:1}` +1 (багтаамжаас хэтрэхгүй) |
| POST | `/api/admin/days/:date/minus` | −1 (сүүлийн бүртгэлийг хасна) |
| DELETE | `/api/admin/entries/:id` | Бүртгэл хасах |
| POST | `/api/admin/days/:date/closed` | `{closed}` тээвэргүй өдөр |
| POST | `/api/admin/days/:date/reset` | Тухайн өдрийг тэглэх |
| PUT | `/api/admin/settings` | `{phone, address, capacity, schedule}` |
| GET | `/api/admin/history?month=YYYY-MM` | Түүх |
