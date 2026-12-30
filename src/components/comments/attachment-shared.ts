export type AttachmentPurpose = 'comment' | 'consultation';
export const commentImageTypes = ['image/jpeg', 'image/png', 'image/webp', 'image/gif'];
export const commentImageLimit = 5 * 1024 * 1024;

const uploadMessages = {
  CONFIGURATION: '图片服务暂时不可用，请稍后重试。',
  INVALID_FILE: '图片格式或内容不符合要求，请重新选择 JPEG、PNG、WebP 或 GIF 图片。',
  FILE_TOO_LARGE: '每张图片不能超过 5 MB，请缩小图片后重试。',
  UNAUTHENTICATED: '登录状态已过期，请重新登录后上传图片。',
  AUTH_UNAVAILABLE: '暂时无法确认登录状态，请稍后重试或重新登录。',
  FORBIDDEN: '图片服务暂时不允许上传，请稍后重试。',
  RATE_LIMITED: '图片上传过于频繁，请稍后重试。',
  TIMEOUT: '图片上传超时，请检查网络后重试。',
  NETWORK: '无法连接图片服务，请检查网络后重试。',
  INVALID_RESPONSE: '图片服务返回异常，请稍后重试。',
  UPLOAD_FAILED: '图片上传未完成，请稍后重试。',
  ABORTED: '上传已取消。',
} as const;

export class ImageUploadError extends Error {
  constructor(readonly code: keyof typeof uploadMessages) {
    super(uploadMessages[code]);
    this.name = 'ImageUploadError';
  }
}
