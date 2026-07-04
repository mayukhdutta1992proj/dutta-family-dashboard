# Running the automated tests — step by step

You don't need to understand Playwright to run this. Just follow these steps in order, and paste me the terminal output at any point where something looks wrong — I'll diagnose and fix it.

## One-time setup

**1. Install Playwright** (only needed once):
```cmd
cd /d D:\Family-Final\dutta-dashboard
npm install
npx playwright install --with-deps chromium
```

**2. Create two dedicated test accounts.**
Go create two free Gmail addresses you control — for example `duttadashboard.testgeneral@gmail.com` and `duttadashboard.testadmin@gmail.com`. These are separate from your real family emails; tests will send OTP requests to them, but you'll never need to actually open these inboxes (the tests read the code straight from the database).

**3. Seed them into Firestore:**
```cmd
node scripts/seed-test-users.js duttadashboard.testgeneral@gmail.com duttadashboard.testadmin@gmail.com
```
This prints two lines like:
```
TEST_GENERAL_EMAIL=duttadashboard.testgeneral@gmail.com
TEST_ADMIN_EMAIL=duttadashboard.testadmin@gmail.com
```

**4. Create `.env.test`** in the project root — copy `.env.test.example`, rename it to `.env.test`, and fill in:
- The two `TEST_..._EMAIL` lines from step 3
- The same `FIREBASE_ADMIN_*` values already in your `.env.local`
- The same `CRON_SECRET` already in your `.env.local`

## Running the tests

**5. Make sure the app is running** in one terminal:
```cmd
npm run dev
```

**6. In a second terminal, run the tests:**
```cmd
npm test
```

You'll see a live pass/fail list in the terminal. When it finishes, view the full visual report (screenshots of any failures included):
```cmd
npm run test:report
```

## If something fails

**Just paste me:**
1. The test name that failed
2. The error message shown in the terminal

I'll tell you whether it's a real bug in the app (and fix it) or a test that needs adjusting to match how the app actually behaves (these are new tests — a few will likely need small tweaks on the first run, which is completely normal).

## Running just one test file (faster, while iterating)

```cmd
npx playwright test tests/e2e/travel.spec.ts
```

## Running with a visible browser (to watch it click through the app)

```cmd
npx playwright test --headed
```
