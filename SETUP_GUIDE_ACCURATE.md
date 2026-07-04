# 🏠 Dutta Family Dashboard — Accurate Setup Guide

> ⚠️ NOTE: The original SETUP_GUIDE.md mentions Google Drive API and a Service Account.
> **Ignore those sections.** The actual code uses Firebase Storage (free, built-in).
> No Google Cloud service account is needed.

---

## What you need before starting
- Node.js 18+ installed (`node -v` to check)
- A Google account (Mayukh's Gmail)
- ~20 minutes

---

## STEP 1 — Install dependencies

```bash
cd dutta-dashboard
npm install
```

---

## STEP 2 — Create a Firebase project (free Spark plan — no credit card)

### 2a. Create project
1. Go to https://console.firebase.google.com
2. **Add project** → name it `dutta-family-dashboard`
3. Disable Google Analytics → **Create project**

### 2b. Enable Authentication
1. Firebase Console → **Authentication** → **Get started**
2. **Sign-in method** → **Email/Password** → Enable
3. Also toggle on **Email link (passwordless sign-in)** under Email/Password

### 2c. Enable Firestore
1. Firebase Console → **Firestore Database** → **Create database**
2. Choose **Production mode**
3. Region: `asia-southeast1` (Singapore — closest to India/Australia)

### 2d. Enable Firebase Storage
1. Firebase Console → **Storage** → **Get started**
2. Choose **Production mode**
3. Use the same region as Firestore (`asia-southeast1`)

### 2e. Get your Firebase config values
1. Firebase Console → **Project Settings** (gear icon) → **General**
2. Scroll to **Your apps** → **Add app** → Web (`</>`)
3. Register as `dutta-dashboard`
4. Copy the config object — it looks like:
   ```js
   apiKey: "AIzaSy...",
   authDomain: "dutta-family-dashboard.firebaseapp.com",
   projectId: "dutta-family-dashboard",
   storageBucket: "dutta-family-dashboard.appspot.com",
   messagingSenderId: "123456789",
   appId: "1:123456789:web:abc123"
   ```

---

## STEP 3 — Google Maps API key

1. Go to https://console.cloud.google.com
2. **APIs & Services** → **Library**
3. Enable **Maps JavaScript API** and **Maps Embed API**
4. **Credentials** → **Create Credentials** → **API Key**
5. Restrict to HTTP referrers: `localhost:3000/*` (add your Vercel domain later)

---

## STEP 4 — Fill in .env.local

Open `.env.local` in the project root and paste your values:

```env
NEXT_PUBLIC_ADMIN_USERNAME=Admin
ADMIN_PASSWORD=Admin        ← change this to something strong

NEXT_PUBLIC_FIREBASE_API_KEY=AIzaSy...
NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN=dutta-family-dashboard.firebaseapp.com
NEXT_PUBLIC_FIREBASE_PROJECT_ID=dutta-family-dashboard
NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET=dutta-family-dashboard.appspot.com
NEXT_PUBLIC_FIREBASE_MESSAGING_SENDER_ID=123456789
NEXT_PUBLIC_FIREBASE_APP_ID=1:123456789:web:abc123

NEXT_PUBLIC_GOOGLE_MAPS_API_KEY=AIzaSy...

NEXT_PUBLIC_APP_URL=http://localhost:3000
```

---

## STEP 5 — Deploy Firebase rules

```bash
npm install -g firebase-tools
firebase login       # logs in with your Google account
firebase use --add   # select dutta-family-dashboard project

# Deploy Firestore and Storage rules
firebase deploy --only firestore:rules,storage
```

---

## STEP 6 — Run locally

```bash
npm run dev
```

Open http://localhost:3000

**First-run checklist:**
- [ ] Login page loads
- [ ] Admin tab: Username=Admin, Password=Admin → redirects to /controller
- [ ] OTP tab: Enter mayukhdutta1992@gmail.com → magic link email arrives
- [ ] /finance is inaccessible to general users
- [ ] Upload a document on /family → file appears in Firebase Console → Storage → family-docs/
- [ ] Travel page shows budget from Finance savings

---

## STEP 7 — Deploy to Vercel

```bash
npx vercel login
npx vercel
```

Or via GitHub:
1. Push code to GitHub (private repo)
2. Import at https://vercel.com/new
3. Add all environment variables from `.env.local` into Vercel's dashboard
4. Deploy

**After deploying:**
- Firebase Console → Authentication → Settings → Authorised Domains → add your `.vercel.app` domain
- Update your Google Maps API key restrictions to include your Vercel domain

---

## What stores what

| Feature | Service | Free tier |
|---|---|---|
| Login (magic link + admin) | Firebase Auth | 10,000/month |
| Finance, travel, doc metadata | Cloud Firestore | 50,000 reads/day |
| Family document files | Firebase Storage | 5 GB, 1 GB/day |

**No Google Drive, no service account, no credit card needed.**

---

## Adding a new family member

1. Edit `src/lib/users.ts` → add to `AUTHORISED_USERS`
2. Edit `firestore.rules` → add email to both `isAuthorisedUser()` functions
3. Edit `storage.rules` → add email to both `isAuthorisedUser()` functions
4. Redeploy rules: `firebase deploy --only firestore:rules,storage`
5. Tell them to use the "Login with Email Link" tab

