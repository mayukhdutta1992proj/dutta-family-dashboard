# 🏠 Dutta Family Dashboard — Setup & Deployment Guide

## Prerequisites
- Node.js 18+
- A Google account (Mayukh's Gmail)
- A Firebase project
- A Google Cloud project

---

## STEP 1 — Clone & Install

```bash
# Extract the project zip / copy files to your machine
cd dutta-family-dashboard
npm install
```

---

## STEP 2 — Firebase Setup

### 2a. Create Firebase Project
1. Go to https://console.firebase.google.com
2. Click **Add project** → name it `dutta-family-dashboard`
3. Disable Google Analytics (not needed) → **Create project**

### 2b. Enable Authentication
1. In Firebase Console → **Authentication** → **Get started**
2. Enable **Email/Password** sign-in provider
3. Enable **Email link (passwordless sign-in)** toggle under Email/Password

### 2c. Add your authorised emails to Firebase Auth
- Firebase Auth doesn't auto-whitelist — your app code handles this via the AUTHORISED_USERS map in `src/lib/users.ts`

### 2d. Enable Firestore
1. Firebase Console → **Firestore Database** → **Create database**
2. Choose **Production mode**
3. Select a region (e.g., `asia-southeast1` for Singapore, closest to India/Australia)
4. Click **Done**

### 2e. Deploy Firestore Security Rules
```bash
npm install -g firebase-tools
firebase login
firebase init firestore  # Select your project
firebase deploy --only firestore:rules
```

### 2f. Get Firebase Config
1. Firebase Console → **Project Settings** (gear icon) → **General**
2. Scroll to **Your apps** → **Add app** → Web (`</>`)
3. Register app as `dutta-dashboard`
4. Copy the `firebaseConfig` object values

---

## STEP 3 — Google Cloud Setup (for Google Drive)

### 3a. Create / Select a Google Cloud Project
1. Go to https://console.cloud.google.com
2. Create a new project or use same project as Firebase
3. Make sure billing is enabled (Drive API has a free tier)

### 3b. Enable Google Drive API
1. Cloud Console → **APIs & Services** → **Library**
2. Search for **Google Drive API** → **Enable**

### 3c. Create a Service Account
1. Cloud Console → **IAM & Admin** → **Service Accounts**
2. Click **Create Service Account**
3. Name: `dutta-dashboard-drive`
4. Click **Done** (no roles needed — Drive API uses file-level permissions)

### 3d. Create Service Account Key
1. Click the service account you just created
2. **Keys** tab → **Add Key** → **Create new key** → **JSON**
3. Download the JSON file (keep it safe, never share it)
4. Open the JSON file — you need:
   - `client_email` → this is `GOOGLE_SERVICE_ACCOUNT_EMAIL`
   - `private_key` → this is `GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY`

### 3e. Share Your Google Drive with the Service Account
**THIS IS IMPORTANT — determines access scope:**

Option A (Recommended — Safest):
- The app uses OAuth scope `drive.file` which ONLY allows access to files the app itself creates
- You do NOT need to share your entire Drive
- The service account will create a `DuttaFamilyDashboard` folder automatically
- Your existing Drive files are 100% protected

Option B (If you want to see the folder in your Drive):
- Open Google Drive → New → Shared drives (or regular folder)
- Share with the service account email with Editor access
- The app will still only touch its own folder

---

## STEP 4 — Google Maps API Key

1. Cloud Console → **APIs & Services** → **Library**
2. Enable **Maps JavaScript API** and **Maps Embed API**
3. **Credentials** → **Create Credentials** → **API Key**
4. Restrict the key to your domain (important for security):
   - Application restrictions: HTTP referrers
   - Add: `localhost:3000/*` and `your-vercel-domain.vercel.app/*`

---

## STEP 5 — Environment Variables

Create `.env.local` in the project root:

```env
# Admin credentials
NEXT_PUBLIC_ADMIN_USERNAME=Admin
NEXT_PUBLIC_ADMIN_PASSWORD=Admin

# Firebase (from Step 2f)
NEXT_PUBLIC_FIREBASE_API_KEY=AIzaSy...
NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN=dutta-family-dashboard.firebaseapp.com
NEXT_PUBLIC_FIREBASE_PROJECT_ID=dutta-family-dashboard
NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET=dutta-family-dashboard.appspot.com
NEXT_PUBLIC_FIREBASE_MESSAGING_SENDER_ID=123456789
NEXT_PUBLIC_FIREBASE_APP_ID=1:123456789:web:abc123

# Google Drive Service Account (from Step 3d)
GOOGLE_SERVICE_ACCOUNT_EMAIL=dutta-dashboard-drive@your-project.iam.gserviceaccount.com
GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY="-----BEGIN RSA PRIVATE KEY-----\nYOUR_KEY_HERE\n-----END RSA PRIVATE KEY-----"
GOOGLE_DRIVE_FOLDER_NAME=DuttaFamilyDashboard

# Google Maps (from Step 4)
NEXT_PUBLIC_GOOGLE_MAPS_API_KEY=AIzaSy...
```

**IMPORTANT:** The private key must have `\n` (literal backslash-n) where line breaks are. Copy from the JSON file carefully.

---

## STEP 6 — Run Locally

```bash
npm run dev
```

Open http://localhost:3000

**First run checklist:**
- [ ] Login page appears
- [ ] Admin tab: Username=Admin, Password=Admin → should redirect to /controller
- [ ] OTP tab: Enter mayukhdutta1992@gmail.com → sign-in email arrives
- [ ] /finance is inaccessible to general users
- [ ] Upload a document on /family → check your Google Drive for `DuttaFamilyDashboard` folder
- [ ] Travel page shows budget from Finance savings

---

## STEP 7 — Deploy to Vercel

```bash
npm install -g vercel
vercel login
vercel

# Set all environment variables in Vercel dashboard:
# Project Settings → Environment Variables → add each from .env.local
```

Or deploy via Vercel Dashboard:
1. Push code to GitHub
2. Import repo at https://vercel.com/new
3. Add all environment variables
4. Deploy

**After deployment:**
- Update Firebase Auth → Authorised domains → add your Vercel domain
- Update Google Maps API key restrictions to include your Vercel domain

---

## Google Drive Folder Structure (auto-created on first upload)

```
📁 DuttaFamilyDashboard/          ← Created automatically
  📁 Mediclaim/                   ← Health insurance documents
  📁 Prescriptions/               ← Doctor prescriptions
  📁 Appointments/                ← Appointment letters, reports
  📁 Other/                       ← Anything else
```

**Security guarantee:** The service account uses `drive.file` OAuth scope.
This scope ONLY allows the app to access files it creates — it cannot read,
edit, list, or delete any pre-existing files in your Google Drive.

---

## ERROR FEEDBACK LOOP — Post-Deployment Checks

### ✅ Auth Module
- [ ] Unregistered email shows "This email is not authorised"
- [ ] Wrong admin password shows "Invalid username or password"
- [ ] 3+ wrong OTPs triggers 60s lockout with countdown

### ✅ Controller Module
- [ ] Welcome message shows correct first name
- [ ] Finance card is locked for general users
- [ ] Direct URL /finance redirects general users to /controller

### ✅ Finance Module
- [ ] 50/30/20 math is accurate
- [ ] Status indicator updates live as you type
- [ ] Savings value feeds into Travel page correctly

### ✅ Family Module
- [ ] Upload creates DuttaFamilyDashboard folder in Drive
- [ ] Document cards appear immediately after upload (Firestore real-time)
- [ ] Preview link opens Google Drive viewer
- [ ] Download link downloads the file
- [ ] Delete is hidden for non-admin users

### ✅ Travel Module
- [ ] Budget = exactly 5% of savings
- [ ] Air: budget > 60,000 ✓
- [ ] Train: 30,000–60,000 ✓
- [ ] Car: 5,000–30,000 ✓
- [ ] No travel: < 5,000 ✓
- [ ] Google Maps embeds when destination entered
- [ ] MakeMyTrip and Google Travel links open correctly

---

## Support

For Firebase issues: https://console.firebase.google.com
For Google Drive API: https://console.cloud.google.com
For Vercel: https://vercel.com/docs
