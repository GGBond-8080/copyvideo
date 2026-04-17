import { createStorage, StorageEnum } from '../base/index.js';
import type { BaseStorageType } from '../base/index.js';

// Detected video info types
export interface DetectedVideo {
  platform: 'douyin' | 'bilibili';
  videoId: string;
  title: string;
  thumbnail: string;
  videoUrl?: string;
  audioUrl?: string;
  pageUrl: string;
}

export type DetectedVideoStorageType = BaseStorageType<DetectedVideo | null>;

// Currently detected video for the active tab
export const detectedVideoStorage: DetectedVideoStorageType = createStorage<DetectedVideo | null>(
  'detected-video',
  null,
  {
    storageEnum: StorageEnum.Session,
    sessionAccessForContentScripts: true,
    liveUpdate: true,
  },
);
