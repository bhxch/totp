// scripts/mock-webdav.ts
// 独立运行 Mock WebDAV（手工/L4 验证）：node --experimental-strip-types scripts/mock-webdav.ts [--port N] [--user U] [--password P]
// 复用测试辅助模块的进程内服务与请求日志。
import { MockWebdav } from '../packages/core/test/versionedSync/helpers/mockWebdav.ts'
import type { RequestLogEntry } from '../packages/core/test/versionedSync/helpers/mockWebdav.ts'

interface Args {
  port: number
  user: string
  password: string
  help: boolean
}

function parseArgs(argv: string[]): Args {
  const out: Args = { port: 0, user: 'user', password: 'pass', help: false }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!
    if (arg === '--') continue
    const eq = arg.indexOf('=')
    const name = eq === -1 ? arg : arg.slice(0, eq)
    const inline = eq === -1 ? undefined : arg.slice(eq + 1)
    const take = (): string | undefined => (inline !== undefined ? inline : argv[++i])
    if (name === '--port' || name === '-p') {
      const value = take()
      const port = Number(value)
      if (value === undefined || !Number.isInteger(port) || port < 0 || port > 65535) {
        throw new Error(`无效端口：${value ?? ''}`)
      }
      out.port = port
    } else if (name === '--user' || name === '-u') {
      out.user = take() ?? ''
    } else if (name === '--password' || name === '-P') {
      out.password = take() ?? ''
    } else if (name === '--help' || name === '-h') {
      out.help = true
    } else {
      throw new Error(`未知参数：${arg}`)
    }
  }
  return out
}

function usage(): string {
  return '用法：node --experimental-strip-types scripts/mock-webdav.ts [--port N] [--user U] [--password P]'
}

function logEntry(e: RequestLogEntry): void {
  const conditional = e.conditionalHeaders === null ? '' : ' CONDITIONAL'
  const violation = e.depthInfinityViolation ? ' DEPTH-INF' : ''
  const dropped = e.dropped ? ' (dropped)' : ''
  console.log(
    `[#${e.seq}] ${e.client ?? '-'} ${e.method} /${e.path} -> ${e.status}${dropped}`
    + ` ${e.durationMs.toFixed(1)}ms committed=${e.committed} bytes=${e.requestBytes}/${e.responseBytes}${conditional}${violation}`,
  )
}

async function main(): Promise<void> {
  let args: Args
  try {
    args = parseArgs(process.argv.slice(2))
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err))
    console.error(usage())
    process.exitCode = 2
    return
  }
  if (args.help) {
    console.log(usage())
    return
  }
  const server = new MockWebdav({
    port: args.port,
    users: { [args.user]: args.password },
    onLog: logEntry,
  })
  await server.start()
  console.log(`Mock WebDAV 已启动：${server.url()}`)
  console.log(`Basic 认证：${args.user}:${args.password}；路径前缀可由 objectPath 决定（如 totp-backup.totpbackup → 同步根 totp-backup.totpbackup.sync/）`)
  const shutdown = (): void => {
    void server.close().then(() => process.exit(0))
  }
  process.on('SIGINT', shutdown)
  process.on('SIGTERM', shutdown)
}

void main()
