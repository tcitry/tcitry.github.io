// The client owns all displayed messages. Do not display remote error text.
const copy = {
  USERNAME_UNAVAILABLE: '请先设置用户名，再发布评论。',
  RATE_LIMITED: '操作过于频繁，请稍后再试。',
  INVALID_ATTACHMENT: '图片已失效，请移除后重新添加。',
  PRO_REQUIRED: '私人咨询仅 Pro 会员可用。已有记录始终可查看。',
  CONSULTATION_UNAVAILABLE: '私人咨询尚未开放。',
  THREAD_CLOSED: '这条咨询已结束，对话记录仍然保留。',
  CLAIMS_UNAVAILABLE: '会员状态暂时无法读取，请稍后重试。',
  REQUEST_CONFLICT: '这次提交的内容已改变，请核对后重试。',
};

export class SocialError extends Error {
  readonly data: {code: string; message?: string; kind?: string};
  constructor(error: unknown) {
    const code = error instanceof Error && Object.hasOwn(copy, error.message) ? error.message : 'UNAVAILABLE';
    super(code);
    this.data = {code, message: copy[code as keyof typeof copy],
      kind: code === 'RATE_LIMITED' ? 'RateLimited' : undefined};
  }
}

export function usernameTokenOptions() { return {skipCache: true}; }
