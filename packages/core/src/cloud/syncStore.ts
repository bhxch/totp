// packages/core/src/cloud/syncStore.ts
// 带版本同步的 SyncStore 工厂与 provider 白名单。
// 白名单仅在对应适配器通过 storeContract 契约测试后放行（当前 WebDAV/S3/GDrive/OneDrive/Gist）。
import type { CloudCred } from './backend'
import type { SyncStore } from '../sync/versioned/types'
import { resolveObjectPath } from './targetPath'
import { createWebdavSyncStore } from './syncStores/webdavSyncStore'
import { createS3SyncStore } from './syncStores/s3SyncStore'
import { createGDriveSyncStore } from './syncStores/gdriveSyncStore'
import { createOneDriveSyncStore } from './syncStores/onedriveSyncStore'
import { createGistSyncStore } from './syncStores/gistSyncStore'

export { createGDriveSyncStore, createGistSyncStore, createOneDriveSyncStore, createS3SyncStore, createWebdavSyncStore }
export {
  GIST_SYNC_MAX_FILENAME_LENGTH,
  gistSyncMaxRevisionFileNameLength,
  gistSyncRootFits,
} from './syncStores/gistSyncStore'

export type SyncStoreProvider = 'webdav' | 's3' | 'gdrive' | 'onedrive' | 'gist'

const VERSIONED_SYNC_PROVIDERS: readonly SyncStoreProvider[] = ['webdav', 's3', 'gdrive', 'onedrive', 'gist']

export function isVersionedSyncProvider(id: string): id is SyncStoreProvider {
  return (VERSIONED_SYNC_PROVIDERS as readonly string[]).includes(id)
}

/** 带版本同步根路径：在既有单对象路径后追加 .sync，与旧单对象文件并存互不覆盖。 */
export function resolveSyncRoot(cred: CloudCred): string {
  return `${resolveObjectPath(cred)}.sync`
}

export function createSyncStore(cred: CloudCred): SyncStore {
  switch (cred.backend) {
    case 'webdav':
      return createWebdavSyncStore(cred)
    case 's3':
      return createS3SyncStore(cred)
    case 'gdrive':
      return createGDriveSyncStore(cred)
    case 'onedrive':
      return createOneDriveSyncStore(cred)
    case 'gist':
      return createGistSyncStore(cred)
    default:
      throw new Error('未知的同步 provider')
  }
}
