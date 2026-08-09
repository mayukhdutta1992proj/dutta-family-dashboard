# Page: Media/Files (`/media-files`)

## Route & File

- **URL**: `/media-files`
- **Page file**: `src/app/media-files/page.tsx`
- **Uses AppShell**: Yes

## Purpose

Document/file management with Google Drive storage. Supports upload, view, download, delete, offline caching, section-based access control, category management, multi-drive-account management.

## Dependencies

| Type | File/Module | Usage |
|------|-------------|-------|
| Component | `AppShell` | Navigation |
| Component | `ImageEditor` (`components/family/`) | Image crop/rotate before upload |
| Component | `DocumentViewerModal` (`components/media/`) | In-app PDF/image viewer |
| Context | `useAuth` (AuthContext) | Role, permissions |
| Context | `useVideoUpload` (VideoUploadContext) | Chunked upload management |
| Lib | `firestore.ts` | `subscribeToFamilyDocs`, `addDocMetadata`, `deleteDocMetadata`, `updateDocCategory`, `updateDocOfflineAvailability`, `DocMetadata` |
| Lib | `storageService.ts` | `deleteFamilyDoc` |
| Lib | `categoryColors.ts` | `getCategoryBadgeClass`, `CATEGORY_COLOR_KEYS` |
| Lib | `pdfDateExtractor.ts` | `guessExpiryDateFromPdf` (expiry auto-detection) |
| Lib | `imageToPdf.ts` | `convertImageToPdf`, `mergeImagesToPdf` |
| Lib | `offlineCache.ts` | `syncOfflineDocs`, `isEligibleForOffline`, `isCached`, `getCachedBlob`, `getPdfWorkerBlobUrl` |
| Lib | `permissions.ts` | `canViewSection` |
| 3rd Party | `react-dropzone` | File selection |
| 3rd Party | `date-fns` | Date formatting |
| 3rd Party | `pdfjs-dist` | PDF rendering + text extraction |
| 3rd Party | `react-hot-toast` | Feedback |

## API Routes

| Route | Method | Purpose |
|-------|--------|---------|
| `/api/family-docs` | GET | Fetch docs (server-filtered by `canViewSection`) |
| `/api/family-docs` | POST | Create doc metadata |
| `/api/family-docs` | PATCH | Update category, offlineAvailable, section |
| `/api/family-docs` | DELETE | Delete doc metadata |
| `/api/admin/categories` | GET/POST/DELETE | Category CRUD |
| `/api/admin/categories/suggest-icon` | POST | Gemini icon suggestion |
| `/api/admin/media-sections` | GET | List sections |
| `/api/admin/drive-accounts` | GET/PATCH/DELETE | Drive account management |
| `/api/drive/upload` | POST | Simple file upload (≤4MB legacy) |
| `/api/drive/download` | GET | File download/stream |
| `/api/drive/delete` | DELETE | Delete from Drive |
| `/api/drive/video-upload-init` | POST | Init chunked upload |
| `/api/drive/video-upload-chunk` | POST | Upload chunk |
| `/api/drive/video-upload-finalize` | POST | Complete upload → create family_docs |
| `/api/drive/oauth-start` | GET | Start Drive OAuth |
| `/api/drive/oauth-callback` | GET | OAuth callback |
| `/api/members/names` | GET | Member names for "Related To" dropdown |

## Data Model: `DocMetadata`

```typescript
interface DocMetadata {
  id?: string;
  docName: string;
  category: string;
  section?: string;        // 'personal' | 'others' | custom
  subfolder?: string;
  relatedTo: string;
  uploadedBy: string;
  uploadedAt: any;
  expiryDate: string | null;
  appointmentDateTime: string | null;
  viewURL: string | null;
  downloadURL: string | null;
  storagePath: string | null;   // Drive file ID
  driveAccountId?: string;
  fileName: string | null;
  mimeType: string;
  size?: string;
  hasFile?: boolean;
  offlineAvailable?: boolean;
}
```

## Key Implementation Details

- **Section-based access**: Docs filtered server-side via `canViewSection(role, perms, section)` in GET handler
- **Upload flow**: `onDrop` → sets files → `handleUpload()` → `startVideoUpload()` per file (chunked pipeline)
- **Offline viewing**: `DocCard.handleView()` → tries `getCachedBlob(doc)` → falls back to live fetch → opens `DocumentViewerModal`
- **Background sync**: `subscribeToFamilyDocs` polls every 8s, writes to `localStorage['dutta_family_docs_cache']`, runs `syncOfflineDocs` to cache admin-flagged docs
- **Category management**: Admin-only panel with add/remove/icon-suggest
- **Expiry scanning**: Single-PDF auto-scans for expiry dates via `guessExpiryDateFromPdf`
- **Image→PDF**: Can merge multiple images into one PDF before upload
- **Section switcher**: Tabs for each visible section (Personal, Others, custom)
- **Subfolder filtering**: Hierarchical organization within sections

## Access Control

- **Minimum access**: Any authenticated user with at least one section visible
- **Upload**: `docAccess === 'edit' || 'full'`
- **Delete**: `docAccess === 'full'` only
- **Category change**: System Admin only
- **Offline toggle**: Any admin
