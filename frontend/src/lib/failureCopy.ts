/**
 * 失败文案三句式（F3 / F9）。
 *
 * 用户对产品的「可靠感」来自失败时的措辞，而不是成功时的动画。
 * 统一返回 { title, reason, next, retained }：
 * - title：一句话说清发生了什么；
 * - reason：为什么；
 * - next：下一步能做什么；
 * - retained：已经保住了什么（没有可保留内容时省略）。
 *
 * 只做真实会遇到的五类，不为多端支付/分享场景造错误码表。
 */
export type FailureKind = 'network' | 'permission' | 'server' | 'content' | 'cancel'

export interface FailureCopy {
  kind: FailureKind
  title: string
  reason: string
  next: string
  retained?: string
}

const NETWORK_RE = /failed to fetch|load failed|networkerror|network request failed|network error|offline|econnrefused|连接失败|网络/i
const PERMISSION_RE = /notallowed|permission|clipboard|denied|forbidden|权限|拒绝/i
const SERVER_RE = /http\s*5\d\d|\b5\d\d\b|server|unavailable|timeout|timed out|服务|服务器|超时/i
const CANCEL_RE = /abort|cancel|取消|中止/i

export function classifyFailure(error: unknown): FailureKind {
  const text = error instanceof Error ? `${error.name} ${error.message}` : String(error ?? '')
  if (NETWORK_RE.test(text)) return 'network'
  if (PERMISSION_RE.test(text)) return 'permission'
  if (SERVER_RE.test(text)) return 'server'
  if (CANCEL_RE.test(text)) return 'cancel'
  return 'content'
}

export function failureCopy(error: unknown): FailureCopy {
  switch (classifyFailure(error)) {
    case 'network':
      return {
        kind: 'network',
        title: '发送失败 · 网络断开',
        reason: '消息没有到达服务端。',
        next: '检查网络后重新发送，输入框里的内容已经回填。',
        retained: '已输入的内容已保留',
      }
    case 'permission':
      return {
        kind: 'permission',
        title: '操作失败 · 没有权限',
        reason: '浏览器或系统拒绝了这次操作。',
        next: '到设置里开启对应权限后重试。',
        retained: '已生成的内容还在',
      }
    case 'server':
      return {
        kind: 'server',
        title: '发送失败 · 服务暂时不可用',
        reason: '服务端没有正常返回。',
        next: '稍后重试；如果反复失败，可先导出已生成的内容。',
        retained: '已生成的行程仍保留在服务端',
      }
    case 'cancel':
      return {
        kind: 'cancel',
        title: '已取消',
        reason: '这次请求被主动中断。',
        next: '可以继续补充指令，或重新发送。',
        retained: '已生成的内容已保留',
      }
    default:
      return {
        kind: 'content',
        title: '发送失败 · 内容未通过',
        reason: '服务端没有接受这次内容。',
        next: '调整后重新发送；长内容可以拆成两段说。',
        retained: '已输入的内容已回填',
      }
  }
}

/* ------------------------------------------------------------------ */
/* F9：只做四种错误码（分享 / 导出 / 上传），其余场景沿用上面的五类。 */
/* ------------------------------------------------------------------ */

export type FailureCode = 'no_network' | 'no_permission' | 'too_large' | 'server_rejected'

const TOO_LARGE_RE = /too large|payload too|413|file size|exceed|过大|超过.*(大小|上限|mb)/i

export function classifyFailureCode(error: unknown): FailureCode {
  const text = error instanceof Error ? `${error.name} ${error.message}` : String(error ?? '')
  if (TOO_LARGE_RE.test(text)) return 'too_large'
  const kind = classifyFailure(error)
  if (kind === 'network') return 'no_network'
  if (kind === 'permission') return 'no_permission'
  return 'server_rejected'
}

export function failureCopyForCode(code: FailureCode): FailureCopy {
  switch (code) {
    case 'no_network':
      return {
        kind: 'network',
        title: '网络断了',
        reason: '设备没有连上网络，这次操作没有完成。',
        next: '检查网络后重试。',
        retained: '内容已保留',
      }
    case 'no_permission':
      return {
        kind: 'permission',
        title: '没有权限',
        reason: '系统拒绝了这次访问。',
        next: '去设置里开启对应权限。',
        retained: '已生成的内容还在',
      }
    case 'too_large':
      return {
        kind: 'content',
        title: '文件太大',
        reason: '文件超过了大小上限。',
        next: '压缩图片，或截取其中一部分再试。',
        retained: '其余内容已保留',
      }
    default:
      return {
        kind: 'server',
        title: '服务暂时不可用',
        reason: '服务端没有正常完成这次请求。',
        next: '稍后重试。',
        retained: '内容已保留',
      }
  }
}

/** 发送按钮为什么暂时不能发；返回 null 表示可以发。按钮不置灰，点下去把原因说出来。 */
export function resolveSendBlockReason({
  text,
  sending,
  readonly,
  tripId,
}: {
  text: string
  sending: boolean
  readonly: boolean
  tripId: string | null
}): string | null {
  if (readonly) return '只读视图不能发送消息'
  if (sending) return '正在生成中；先点右侧方块停止，再发新消息'
  if (!text.trim()) return '先写一句想改的内容，或点上方推荐词'
  if (!tripId) return '行程还没准备好，稍等一下再发送'
  return null
}
