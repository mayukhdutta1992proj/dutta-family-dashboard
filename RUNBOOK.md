# Dutta Family Dashboard — Runbook

> Everything you need to maintain this app in under 15 minutes per task.
> Written by Mayukh for future-Mayukh (and anyone else who ever needs to touch this).

---

## How to redeploy after a code change

1. Make your changes on a **feature branch** (never directly on `main`)
2. `git add . && git commit -m "describe what you changed"`
3. `git push origin your-branch-name`
4. Open GitHub → create a Pull Request to `main`
5. Wait for CI to go green (TypeScript + build check, ~2 minutes)
6. Merge the PR → Vercel auto-deploys in ~60 seconds
7. Verify at your Vercel URL — no manual steps needed

---

## How to add a new authorised family member

1. Open `src/lib/users.ts`
2. Add their entry to `AUTHORISED_USERS`:
   ```typescript
   'newmember@gmail.com': {
     name: 'NewName',
     role: 'general',       // or 'admin' if needed
     email: 'newmember@gmail.com',
   },
   ```
3. Open `firestore.rules` — add their email to the whitelist in `isAuthorisedUser()`
4. Commit, push, create PR, merge (CI must pass)
5. In Firebase Console → Authentication → add their email as an authorised domain if needed
6. Tell them to visit the URL and use "Login with Email Link"

---

## How to rotate the Admin password

1. Go to [Vercel Dashboard](https://vercel.com) → your project → Settings → Environment Variables
2. Edit `NEXT_PUBLIC_ADMIN_PASSWORD` → set your new strong password
3. Click Save → Redeploy (Settings → Deployments → Redeploy latest)
4. Update your local `.env.local` to match
5. Test Admin login at the production URL before closing the browser

---

## How to check what's in Firestore

1. [Firebase Console](https://console.firebase.google.com) → your project → Firestore Database
2. Collections:
   - `finance/current_month` — income and slider values for the current month
   - `family_docs` — metadata for every uploaded document (Drive file IDs live here)
   - `travel_plans` — saved trip records
3. You can edit values directly in the console for corrections
4. **Never delete** `family_docs` entries without also deleting the corresponding Drive file

---

## How to check what's in Google Drive

1. Open [drive.google.com](https://drive.google.com) with your personal Gmail (mayukhdutta1992@gmail.com)
2. Look for the folder `DuttaFamilyDashboard` — created automatically on first upload
3. Subfolders: `Mediclaim/`, `Prescriptions/`, `Appointments/`, `Other/`
4. The service account can **only** access files inside this folder (OAuth `drive.file` scope)
5. If the folder is accidentally deleted, it will be recreated on the next upload

---

## What to do if Drive uploads fail

**Symptom:** Upload spinner hangs or shows "Unable to reach document storage"

**Check in order:**
1. Vercel → your project → Functions → check `/api/drive/upload` logs for error messages
2. Google Cloud Console → Service Accounts → check the `dutta-dashboard-drive` account is active
3. Check the service account key hasn't expired — JSON keys don't expire but can be revoked:
   - Cloud Console → IAM → Service Accounts → your account → Keys tab
   - If revoked: Create new key → download JSON → update `GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY` in Vercel → redeploy
4. Check Google Drive API is still enabled: Cloud Console → APIs → Google Drive API → must show "Enabled"

---

## What to do if email sign-in links stop arriving

**Symptom:** User enters Gmail, clicks send, no email arrives

**Check in order:**
1. Firebase Console → Authentication → Users — does the email appear there after they try?
2. Check spam/promotions folder in Gmail
3. Firebase Console → Authentication → Settings → check "Email link expiration" is still 1 hour
4. Verify the Vercel domain is still in Firebase's Authorised Domains list
5. Firebase has rate limits on email sends — if a user tried many times, wait 10 minutes

---

## How to roll back a bad deployment

1. Vercel → your project → Deployments
2. Find the last known-good deployment
3. Click the three-dot menu → Promote to Production
4. Takes effect in ~10 seconds, no rebuild needed

---

## Monthly maintenance checklist (5 minutes)

- [ ] Check Vercel Analytics — any pages loading slowly?
- [ ] Firebase Console → Usage → check Firestore reads/writes are within free tier (50K reads/day)
- [ ] Check Drive storage in your Google account — family docs adding up?
- [ ] Verify all 4 family members can still log in (sign-in links expire if Firebase changes)
- [ ] Review any open GitHub issues from UAT feedback

---

## Free tier limits (as of 2026)

| Service | Free limit | Current usage |
|---|---|---|
| Firebase Firestore | 50,000 reads/day, 20,000 writes/day | Very low — ~50 reads/day for 4 users |
| Firebase Auth | 10,000 sign-ins/month | ~8-12/month for 4 users |
| Google Drive API | 1 billion requests/day | Negligible |
| Vercel | 100GB bandwidth/month, unlimited deploys | Well within limits |
| Google Maps Embed | $200 free credit/month | Maps Embed API is free, no credit card charges |

None of these should ever be exceeded for a 4-person family app.

---

## Contact / ownership

- **Developer and admin:** Mayukh Dutta — `mayukhdutta1992@gmail.com`
- **GitHub repo:** `github.com/mayukhdutta/dutta-family-dashboard` (private)
- **Production URL:** `dutta-dashboard.vercel.app` (update this when known)
- **Firebase project:** `dutta-family-dashboard`
- **Google Cloud project:** same as Firebase or separate (update this)
