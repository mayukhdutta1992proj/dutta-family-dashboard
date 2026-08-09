# Page: Travel (`/travel`)

## Route & File

- **URL**: `/travel`
- **Page file**: `src/app/travel/page.tsx`
- **Uses AppShell**: Yes

## Purpose

Travel savings tracker + AI trip-planning assistant. Tracks savings goals, expenses, and provides Gemini-powered trip suggestions.

## Dependencies

| Type | File/Module | Usage |
|------|-------------|-------|
| Component | `AppShell` | Navigation |
| Context | `useAuth`, `hasPersonalAccess` | Access gating |
| Lib | `firestore.ts` | `subscribeToTravelSavings`, `subscribeToTravelUtilised`, `addTravelUtilised`, `addAdditionalSavings`, `saveTravelEntry` |
| Lib | `offlineSafeNavigate` | Navigation |
| 3rd Party | `react-hot-toast` | Feedback |

## API Routes

| Route | Method | Purpose |
|-------|--------|---------|
| `/api/travel/savings` | GET/POST | Travel savings CRUD |
| `/api/travel/utilised` | GET/POST | Utilised amount tracking |
| `/api/travel/additional-savings` | POST | Add extra savings |
| `/api/travel/ai-assistant` | POST | Gemini trip-planning chat |
| `/api/travel/plans` | GET/POST/DELETE | Travel plan CRUD |
| `/api/travel/reset` | POST | Reset travel data |

## Key Implementation Details

- Savings goal tracking with progress visualization
- Utilised/spent amount tracking per trip
- Additional savings entries
- AI assistant: calls Gemini 2.5 Flash with trip context (destination, budget, mode)
- Plans: save/load multiple trip plans
- Reset: clears all travel data (admin action)

## AI Assistant Pattern (`/api/travel/ai-assistant`)

```typescript
const GEMINI_MODEL = 'gemini-2.5-flash';
const GEMINI_URL = `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent`;
// Uses process.env.GEMINI_API_KEY
// Auth: isAuthenticatedRequest + isPersonalAccessRequest + perms.travelAiChat
// Body: { contents: [{ parts: [{ text: prompt }] }] }
// Response: data?.candidates?.[0]?.content?.parts?.[0]?.text?.trim()
```

## Access Control

- **Minimum access**: Personal-access (any role — admin or general member)
- **Proxy guard**: PERSONAL_ONLY_ROUTES
- **API enforcement**: `isAuthenticatedRequest` + `isPersonalAccessRequest`
- **AI assistant**: additionally requires `perms.travelAiChat === true`
