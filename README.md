# Jana Sambad – जन संवाद

Civic feedback, Help desk (Sahayata), blood donors, volunteers and committees: one web app that installs on phones like a normal app (PWA). It runs on **Cloudflare Workers + D1** (free plan is enough to start) and deploys automatically from **GitHub**.

```
public/              the app (index.html, manifest, service worker, icons)
src/worker.js        the API: login, live sync, save, bulk import
migrations/          D1 table (the Worker also creates it by itself)
wrangler.toml        Cloudflare settings  ← paste your D1 database ID here
docs/                full PostgreSQL/Supabase schema for a later, bigger version
```

## Deploy (no command line needed)

**1. GitHub**
- github.com → **New repository** → name `jana-sambad` (Private is fine) → Create.
- **Add file → Upload files** → drag in everything from this zip (the folders too) → Commit.

**2. Create the database (D1)**
- Cloudflare dashboard → **Storage & Databases → D1 SQL Database → Create**.
- Name: `jana-sambad-db` → Create → copy the **Database ID**.
- In GitHub, open `wrangler.toml` → ✏️ edit → replace `PASTE-YOUR-D1-DATABASE-ID-HERE` with that ID → Commit.

**3. Connect GitHub to Cloudflare**
- Cloudflare → **Workers & Pages → Create → Import a repository** → choose `jana-sambad`.
- Build command: leave empty. Deploy command: `npx wrangler deploy` (default) → **Deploy**.
- After a minute you get a link such as `https://jana-sambad.<your-subdomain>.workers.dev`.
- From now on, every commit to GitHub redeploys automatically.

**4. Set the PINs (secrets)**
- Worker → **Settings → Variables and Secrets → Add**. Choose type **Secret** for each:

| Name | Example | Meaning |
|---|---|---|
| `ADMIN_PIN` | `48291736` | Super Admin login |
| `LEAD_PINS` | `kmc:592013,pkr:771204` | Committee Lead PIN for each palika (codes below) |
| `TOKEN_SECRET` | any 40+ random characters | signs login sessions |

- Deploy again (or push any commit) so the secrets are active.

**5. First use**
- Open the link → top role menu → **Super Admin** → enter `ADMIN_PIN`.
- **Modules → Load sample data to server** to try it, or start adding real committees and members under **Committees**.
- Open `/api/health` to check: it should show `"ok":true`.

## Install on phones
- **Android (Chrome):** open the link → **Install app** button in the header (or ⋮ menu → *Install app / Add to Home screen*).
- **iPhone (Safari):** Share button → **Add to Home Screen**.
- Citizens use it without login. Super Admin and Committee Leads pick their role and type their PIN on the phone.

## Palika codes for `LEAD_PINS`
kmc Kathmandu Metro · kir Kirtipur · bnk Budhanilkantha · tok Tokha · chg Chandragiri · lmc Lalitpur Metro · gdw Godawari · bhr Bharatpur Metro · rtn Ratnanagar · pkr Pokhara Metro · anp Annapurna RM · mch Machhapuchchhre RM · brt Biratnagar Metro · sdh Sundarharaicha · btw Butwal · sdn Siddharthanagar · tlt Tilottama
(To add more palikas, add rows to the `PALIKAS` list in `public/index.html`.)

## Accounts (username + password)
- Anyone can tap **Log in → Create account** on the phone.
  - **Citizen / volunteer:** works immediately.
  - **Committee member:** picks palika, committee and role; the account works as a citizen until the Super Admin approves it. Approval adds them to the committee and opens committee screens automatically (within ~30 seconds, no re-login).
- Super Admin: **Users & approvals** page → Approve / Reject, change access (Citizen / Committee Lead / Super Admin), set palika, disable accounts, reset passwords.
- `ADMIN_PIN` still works (tab **Admin PIN**) so you can never lock yourself out. Tip: create your own account, then make it Super Admin on the Users page.
- Logged-in users can write **suggestion articles** from the phone (✎ button). Articles from non-staff wait for review; the admin opens them and taps Publish.

## Real Android app (APK / Play Store) — optional
The installable web app (PWA) is enough for most people. If you want an APK file to share or a Play Store listing:
1. Go to **https://www.pwabuilder.com** → paste your app link → Start.
2. **Package for stores → Android → Generate** → download the zip.
3. The zip has an `.apk` (to install directly; phones must allow "Install unknown apps") and an `.aab` (for Google Play, needs a $25 developer account).
4. The zip also has `assetlinks.json`. Put it in this repo at `public/.well-known/assetlinks.json` and commit, so the app opens full-screen without a browser bar.
Keep the signing key file from that zip safe: you need it for every future update.

## Who can see what
- **Public (no login):** can submit gunaso/sujab, send Help desk messages, register as donor/volunteer, read articles, search donors, react/comment. Committee member phone numbers are hidden from the public.
- **Help desk privacy:** a citizen's phone keeps a secret key for each message, so only that phone (and staff) can read the conversation.
- **Super Admin / Committee Lead:** everything else, after login (session lasts 30 days; a disabled account is blocked immediately).

## Run on your computer (optional)
```
npm install
copy .dev.vars.example .dev.vars    (Windows)   |   cp .dev.vars.example .dev.vars
npx wrangler dev                    → http://localhost:8787
```

## Not in this version yet
- Photos are not uploaded to the server yet (only "photo attached" is saved). Next step: Cloudflare R2.
- Push notifications / SMS to tagged members (next: Web Push + Sparrow/Aakash SMS).
- Committee Leads currently receive data from all palikas from the server; the screens filter to their palika. Per-palika filtering on the server is the next hardening step.
- Forgotten passwords are reset by the Super Admin (no SMS/email reset yet).
