// packages/core/src/cloud/syncStore.ts
// 带版本同步的 SyncStore 工厂与 provider 白名单。
// 白名单仅在对应适配器通过 storeContract 契约测试后放行（当前 WebDAV/S3/GDrive/OneDrive）。
import type { CloudCred } from './backend'
import type { SyncStore } from '../sync/versioned/types'
import { resolveObjectPath } from './targetPath'
import { createWebdavSyncStore } from './syncStores/webdavSyncStore'
import { createS3SyncStore } from './syncStores/s3SyncStore'
import { createGDriveSyncStore } from './syncStores/gdriveSyncStore'
import { createOneDriveSyncStore } from './syncStores/onedriveSyncStore'

export { createGDriveSyncStore, createOneDriveSyncStore, createS3SyncStore, createWebdavSyncStore }

export type SyncStoreProvider = 'webdav' | 's3' | 'gdrive' | 'onedrive' | 'gist'

const VERSIONED_SYNC_PROVIDERS: readonly SyncStoreProvider[] = ['webdav', 's3', 'gdrive', 'onedrive']

export function isVersionedSyncProvider(id: SyncStoreProvider): boolean {
  return VERSIONED_SYNC_PROVIDERS.includes(id)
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
      throw new Error('同步适配器尚未实现')
    default:
      throw new Error('未知的同步 provider')
  }
}
