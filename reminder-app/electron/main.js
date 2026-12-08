const { app, BrowserWindow, ipcMain, Tray, Menu, nativeImage, screen, powerMonitor, shell } = require('electron')
const path = require('path')
const fs = require('fs')
const { execFile } = require('child_process')
const Store = require('electron-store')

// 初始化本地存储
const store = new Store()

// 诊断日志：dev 打终端；打包后没有终端、console.log 会丢，所以同时追加写到
// userData 下的 pet-window-debug.log，开机自启 / 休眠唤醒后也能事后查看
function debugLog(msg) {
  const line = `[${new Date().toISOString()}] ${msg}`
  console.log(line)
  try {
    fs.appendFileSync(path.join(app.getPath('userData'), 'pet-window-debug.log'), line + '\n')
  } catch (e) { /* 写盘失败忽略，不影响主流程 */ }
}

// 应用图标路径：dev 用 public/，打包后用 dist/（vite 构建时已把 public 复制到 dist）
const isDev = process.env.NODE_ENV === 'development'
const iconPath = path.join(__dirname, isDev ? '../public/icon.png' : '../dist/icon.png')

// 开机自启时由 setLoginItemSettings 的 args 注入 --hidden，据此静默启动（不弹出主窗口）
const startHidden = process.argv.includes('--hidden')

// 单实例锁：防止应用被重复打开（否则两层宠物叠在一起、每条提醒响两遍、两套存储互相覆盖）。
// 抢不到锁说明已有实例在运行，立即退出；唤起主窗口的事交给已有实例（见下面 second-instance）
if (!app.requestSingleInstanceLock()) {
  app.exit(0)
}

// 已在运行时又被启动了一次（比如托盘里挂着，用户又去双击了图标）：把主窗口唤到前台
app.on('second-instance', () => {
  if (mainWindow) {
    if (mainWindow.isMinimized()) mainWindow.restore()
    mainWindow.show()
    mainWindow.focus()
  }
})

// 主窗口
let mainWindow = null
// 宠物窗口
let petWindow = null
// 托盘图标
let tray = null
// 是否正在退出应用（区分“真正退出”和“关闭按钮最小化到托盘”）
let isQuitting = false
// 主窗口当前是否「应该」隐藏在托盘（close 到托盘 / --hidden 静默启动时为 true；show 时为 false）。
// explorer 重启会把隐藏在托盘的主窗口翻成“可见+最小化”挤进任务栏，靠此标志识别并收回
let mainWindowHiddenByTray = false

// 创建主窗口
function createMainWindow() {
  mainWindow = new BrowserWindow({
    width: 420,
    height: 640,
    resizable: false,
    show: false,
    frame: false,
    icon: iconPath,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      // 提醒调度器与好感度衰减跑在本窗口的渲染进程里；窗口收进托盘后
      // Chromium 会把隐藏页面的定时器节流到约每分钟一次，导致提醒迟到、
      // 预告丢失、心情衰减变慢，这里必须关掉节流
      backgroundThrottling: false
    }
  })

  // 隐藏默认菜单栏
  mainWindow.setMenuBarVisibility(false)

  // 静默自启时主窗口虽不 show，但 Windows 偶发会给它留一个点了没反应的任务栏
  // 幽灵图标；隐藏期先 skipTaskbar，真正显示时再恢复正常任务栏行为
  if (startHidden) {
    mainWindow.setSkipTaskbar(true)
    mainWindowHiddenByTray = true
  }
  mainWindow.on('show', () => {
    mainWindow.setSkipTaskbar(false)
    mainWindowHiddenByTray = false
  })

  if (process.env.NODE_ENV === 'development') {
    mainWindow.loadURL('http://localhost:5173')
  } else {
    mainWindow.loadFile(path.join(__dirname, '../dist/index.html'))
  }

  // 关闭时最小化到托盘；关掉了"关闭到托盘"则整个退出——
  // 提醒调度器跑在主窗口渲染进程里，若只关主窗口留着宠物窗口，
  // 宠物会变成"看着还在、永远不再提醒"的半死状态
  mainWindow.on('close', (event) => {
    if (isQuitting) return
    const settings = store.get('settings', {})
    if (settings.closeToTray !== false) {
      event.preventDefault()
      mainWindow.hide()
      mainWindowHiddenByTray = true
    } else {
      isQuitting = true
      app.quit()
    }
  })

  mainWindow.on('closed', () => {
    mainWindow = null
  })

  mainWindow.on('ready-to-show', () => {
    // 开机自启（--hidden）时不显示主窗口，隐藏到托盘；由托盘点击唤出
    if (!startHidden) {
      mainWindow.show()
    }
  })
}

// 按主显示器工作区把宠物窗口铺满。开机自启时显卡驱动/DPI/多显示器往往还没就绪，
// 此时拿到的 workArea 是临时的小值——屏幕稳定后会触发 display-metrics-changed，
// 由本函数把窗口重新铺满到正确尺寸（否则宠物会挤在屏幕左上角的小区域里、显得变小）
// 宽高 ±2px 视为一致（与 signatureMatches 同一容差）：150% 缩放下 workArea 报 1707、
// 窗口 getBounds 恒为 1708（设备像素取整，setBounds 写 1707 也收不回来），逐字节比较
// 会把每次 refit 都误判成失配——既刷屏日志又空跑 setBounds
function boundsMatchWorkArea(old, target) {
  return old.x === target.x && old.y === target.y &&
    Math.abs(old.width - target.width) <= 2 &&
    Math.abs(old.height - target.height) <= 2
}

function refitPetWindow() {
  if (!petWindow || petWindow.isDestroyed()) return
  const display = screen.getPrimaryDisplay()
  const target = display.workArea
  const old = petWindow.getBounds()
  // 仅在真失配（超出容差）时才 setBounds + 记录；容差内的 1px 取整抖动不算失配
  if (!boundsMatchWorkArea(old, target)) {
    debugLog(`[PetWindow] bounds 失配，纠正 old=${JSON.stringify(old)} new=${JSON.stringify(target)} scaleFactor=${display.scaleFactor}`)
    petWindow.setBounds(target)
  }
  // 幂等重申一次 DeleteTab 兜底。窗口已带 WS_EX_TOOLWINDOW（见 createPetWindow），任务栏
  // 本就不会给它发按钮，这行平时是空操作
  petWindow.setSkipTaskbar(true)
}

// ===== 显示器指纹与开机自启 DPI 看门狗 =====
// 根因（2026-08-04 日志实锤）：开机自启时 Electron 的 screen 模块可能整体停留在
// 桌面就绪前的错误读数（如 1920×1080@1，实际 1707×912@1.5），且 display-metrics-changed
// 一直不补发——refitPetWindow 读到的 workArea 本身就是错的，所有自愈路径全部空转。
// 对策：把「上次正常会话的显示器指纹」持久化；静默自启时若当前读数与指纹不符、
// 又等不来任何 display 事件，判定 screen 读数陈旧，原地重启一次应用（此时桌面已
// 就绪，重启后读数即正确）。--dpi-relaunched 标记保证最多重启一次，防死循环。

const SIG_KEY = 'lastDisplaySignature'

function currentDisplaySignature() {
  const d = screen.getPrimaryDisplay()
  return { ...d.workArea, scaleFactor: d.scaleFactor }
}

// 宽高容忍 ±2px：Windows 150% 缩放下 workArea 宽度会在 1707/1708 间反复抖（见历史日志），不算失配
function signatureMatches(a, b) {
  if (!a || !b) return false
  return a.scaleFactor === b.scaleFactor &&
    a.x === b.x && a.y === b.y &&
    Math.abs(a.width - b.width) <= 2 &&
    Math.abs(a.height - b.height) <= 2
}

// 本次会话收到过的 display 事件数——事件在流动说明 screen 模块是活的、读数可信。
// 用计数而非布尔：唤醒时的看门狗只关心「唤醒之后」有没有新事件，开机时的旧事件不算数
let displayEventCount = 0
// 看门狗单例定时器（开机与唤醒共用，避免并发两轮）
let watchdogTimer = null

// 判定 screen 读数是否陈旧并自愈。trigger 仅用于日志；allowRelaunch 控制超时后
// 能否用静默重启自愈（唤醒时若主窗口正被使用则不重启、只记日志等 display 事件）
function runDisplayWatchdog(trigger, allowRelaunch) {
  const now0 = currentDisplaySignature()
  const stored = store.get(SIG_KEY)
  if (!stored || signatureMatches(stored, now0)) {
    store.set(SIG_KEY, now0)
    return
  }
  if (watchdogTimer) return

  const eventCount0 = displayEventCount
  const relaunched = process.argv.includes('--dpi-relaunched')
  debugLog(`[Watchdog] (${trigger}) 读数与指纹不符 stored=${JSON.stringify(stored)} now=${JSON.stringify(now0)} relaunched=${relaunched} allowRelaunch=${allowRelaunch}`)

  const INTERVAL = 5 * 1000
  const TIMEOUT = 90 * 1000
  let waited = 0
  watchdogTimer = setInterval(() => {
    waited += INTERVAL
    const now = currentDisplaySignature()
    // 期间来过新事件（事件处理里已刷新指纹）或读数自己恢复了：铺回窗口，收工
    if (displayEventCount > eventCount0 || signatureMatches(stored, now)) {
      debugLog(`[Watchdog] (${trigger}) 读数恢复 now=${JSON.stringify(now)} 新事件数=${displayEventCount - eventCount0}`)
      clearInterval(watchdogTimer)
      watchdogTimer = null
      store.set(SIG_KEY, now)
      refitPetWindow()
      return
    }
    if (waited >= TIMEOUT) {
      clearInterval(watchdogTimer)
      watchdogTimer = null
      if (allowRelaunch && !relaunched) {
        debugLog(`[Watchdog] (${trigger}) 超时且无 display 事件，判定 screen 读数陈旧，静默重启自愈`)
        isQuitting = true
        // 重启参数：去掉旧标记、补上 --hidden（唤醒场景下手动启动的会话重启后
        // 不能让主窗口突然弹出来）、带上防循环标记
        const args = process.argv.slice(1).filter(a => a !== '--dpi-relaunched')
        if (!args.includes('--hidden')) args.push('--hidden')
        args.push('--dpi-relaunched')
        app.relaunch({ args })
        app.exit(0)
      } else if (trigger === 'boot' && relaunched) {
        // 重启过一次还对不上：多半是用户真的换了分辨率/显示器，接受当前读数
        debugLog(`[Watchdog] (boot) 重启后读数仍不符，接受当前读数 now=${JSON.stringify(now)}`)
        store.set(SIG_KEY, now)
        refitPetWindow()
      } else {
        // 不便重启（主窗口使用中等）：保留好指纹，指望后续 display 事件 / 冒气泡 refit 修复
        debugLog(`[Watchdog] (${trigger}) 超时放弃本轮，保留指纹等待 display 事件`)
      }
      return
    }
    // screen 若无事件地悄悄修正了读数，这里也能把窗口铺回去
    refitPetWindow()
  }, INTERVAL)
}

// 开机检查：手动启动时桌面必然已就绪、读数可信，直接刷指纹；静默自启才需要看门狗
function startDisplayWatchdog() {
  if (!startHidden) {
    store.set(SIG_KEY, currentDisplaySignature())
    return
  }
  runDisplayWatchdog('boot', true)
}

// ===== 宠物窗口渲染进程就绪看门狗 =====
// 开机自启时渲染进程初始化可能卡住（页面/JS 加载慢或失败），导致宠物组件不挂载、
// 提醒时不弹宠物（用户只能手动重启应用）。渲染进程初始化完成会发 'pet-renderer-ready'；
// 主进程在窗口创建后设超时，超时未收到则 reload 重新加载（限次防死循环）。
const PET_READY_TIMEOUT = 30 * 1000
const MAX_PET_RELOAD = 2
let petReadyTimer = null
let petReloadCount = 0

function armPetReadyWatchdog() {
  if (petReadyTimer) clearTimeout(petReadyTimer)
  petReadyTimer = setTimeout(() => {
    petReadyTimer = null
    if (!petWindow || petWindow.isDestroyed()) return
    if (petReloadCount >= MAX_PET_RELOAD) {
      debugLog(`[PetWindow] 渲染进程 ${PET_READY_TIMEOUT / 1000}s 未就绪，已达 reload 上限(${MAX_PET_RELOAD})，放弃自愈`)
      return
    }
    petReloadCount++
    debugLog(`[PetWindow] 渲染进程 ${PET_READY_TIMEOUT / 1000}s 未就绪，第 ${petReloadCount} 次 reload 自愈`)
    petWindow.webContents.reload()
    armPetReadyWatchdog()
  }, PET_READY_TIMEOUT)
}

function onPetRendererReady() {
  if (petReadyTimer) {
    clearTimeout(petReadyTimer)
    petReadyTimer = null
  }
  const reloaded = petReloadCount
  petReloadCount = 0
  debugLog(`[PetWindow] 渲染进程就绪${reloaded ? `（经 ${reloaded} 次 reload 后恢复）` : ''}`)
}

// ===== explorer 重启看门狗 =====
// 背景（2026-08-19 实锤）：本机 explorer.exe 频繁崩溃重启（事件日志每天 1~2 次，
// ucrtbase.dll 0xc0000409，崩溃的 explorer 里加载着多个第三方注入模块，未逐一验证）。
// 任务栏随 explorer 整体重建、桌面合成器重启：当时宠物窗口以 "Live2D Pet" 幽灵图标挤进
// 任务栏（focusable:false 点不动——现已由 WS_EX_TOOLWINDOW 从规则上排除，见
// createPetWindow），隐藏在托盘的主窗口会被翻成「可见+最小化」占任务栏，透明窗口的渲染
// 表面也会失效（宠物消失）。Electron 不向页面暴露 TaskbarCreated，只能主动发现 explorer
// 重启再自愈。
//
// 探测手段（2026-12-02 实测）：explorer 重启时 Electron 不触发任何事件——screen 的
// display-*、窗口事件、app 的焦点事件全都不响，工作区尺寸也不变——所以只能轮询。
// 用两级检查兼顾开销与延迟：
//   1) 廉价存活检查：每秒对已知的 explorer pid 调一次 process.kill(pid, 0)，只是一次
//      系统调用、不产生进程。进程退出后即使内核对象还被别的进程握着（WER 收集报告时）
//      也抛 ESRCH，所以退出后 1 秒内就能发现。
//   2) tasklist：只在需要发现 pid 时才跑——启动时、发现退出后找新进程、每 60 秒对账一次。
//      tasklist 一次约 94ms 墙上时间 / 36ms CPU；固定 5 秒轮询一天要起 1.7 万次进程，
//      这样做一天约 1.5 千次，发现重启却快得多。
//
// tasklist 必须按当前会话过滤：它列出的是**所有会话**的 explorer.exe，旧会话注销时可能
// 留下卡死的僵尸 explorer 排在最前（11-18 起一个 24KB 的僵尸在旧会话里活了 8 天，看门狗
// 基线一直是它，期间 explorer 每次崩溃都发现不了）。CSV 行形如
// "explorer.exe","1234","Console","5","24 K"（镜像名 | 会话名 | 会话号 | 内存），镜像名
// 可能是中文，只按数字解析
const SHELL_TICK_MS = 1000             // 廉价存活检查的节奏
const SHELL_FAST_SCAN_MS = 1000        // 等 explorer 出现时的快节奏
const SHELL_SLOW_SCAN_MS = 5 * 1000    // 一直等不到时的慢节奏
const SHELL_FAST_WINDOW_MS = 20 * 1000 // 快节奏持续的时间，超过后退回慢节奏
const SHELL_RESCAN_MS = 60 * 1000      // 存活时定期用 tasklist 对账的间隔（同会话新增了 explorer 等）
const SHELL_AWAIT_NEW_MS = 60 * 1000   // 有 explorer 退出后，等新进程出现的最长记挂时间
// 检测到重启后的二次自愈延迟：新 explorer 进程出现后任务栏还要几秒才建好，第一次自愈可能过早
const EXPLORER_HEAL_REPEAT_MS = 10 * 1000
// 同理，托盘提示文字更晚再补一次
const SHELL_TRAY_TIP_MS = 40 * 1000

// 返回 tasklist 的 CSV 输出；失败时返回 null（与「没有匹配项」区分开：后者 tasklist 正常
// 退出并打印一行提示信息）
function runTasklist(filters) {
  const args = ['/FO', 'CSV', '/NH']
  for (const f of filters) args.push('/FI', f)
  return new Promise((resolve) => {
    // 异步、windowsHide 不闪窗
    execFile('tasklist', args, { windowsHide: true }, (err, stdout) => {
      resolve(err ? null : String(stdout))
    })
  })
}

// 当前进程所在会话号：拿自身 PID 查 tasklist，取第 4 列
async function querySessionId() {
  const out = await runTasklist([`PID eq ${process.pid}`])
  const m = out && out.match(/","\d+","[^"]*","(\d+)","/)
  return m ? Number(m[1]) : null
}

let sessionId = null

// 本会话当前所有 explorer.exe 的 pid。默认配置下一个会话只有一个；系统若开了「在单独的
// 进程中打开文件夹窗口」会有多个，全部跟踪。tasklist 自身失败时返回 null
async function queryExplorerPids() {
  if (sessionId === null) {
    sessionId = await querySessionId()
    if (sessionId !== null) debugLog(`[ExplorerWatch] 当前会话号=${sessionId}`)
  }
  // 会话号查不到（tasklist 异常）时退化为不过滤
  const out = sessionId !== null
    ? await runTasklist(['IMAGENAME eq explorer.exe', `SESSION eq ${sessionId}`])
    : await runTasklist(['IMAGENAME eq explorer.exe'])
  if (out === null) return null
  return [...out.matchAll(/"explorer\.exe","(\d+)"/gi)].map(m => Number(m[1]))
}

// 进程是否还在。只有 ESRCH（进程号不存在）才算没了；EPERM（进程在但无权打开，如别的
// 会话里的僵尸 explorer）等其它错误一律按「还在」处理
function isProcessAlive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    return e.code !== 'ESRCH'
  }
}

async function watchExplorerRestart() {
  let known = new Set()        // 本会话当前已知的 explorer pid
  let baselineDone = false     // 基线建立之后，再有 explorer 退出才算 shell 重启
  let awaitingUntil = 0        // 有已知的 explorer 退出了、在等新进程出现：到期前新 pid 一出现就自愈
  let died = []                // 这次事件里退出的 pid，仅用于日志
  let emptySince = 0           // 本会话一个 explorer 都没有的状态是从何时开始的（0 = 不处于该状态）
  let lastScan = 0             // 上次成功 tasklist 的时间
  let scanBackoff = SHELL_SLOW_SCAN_MS   // tasklist 连续失败时的重试间隔（指数退避，封顶对账间隔）

  // 等 explorer 出现的节奏：先快后慢，省得一直等不到时无谓地起进程
  const scanDelay = (waited) => (waited < SHELL_FAST_WINDOW_MS ? SHELL_FAST_SCAN_MS : SHELL_SLOW_SCAN_MS)

  async function tick() {
    try {
      const now = Date.now()

      // 1) 廉价存活检查：已知的 explorer 里谁没了
      const gone = [...known].filter(p => !isProcessAlive(p))
      for (const p of gone) known.delete(p)
      if (gone.length && baselineDone) {
        if (awaitingUntil <= now) died = []
        awaitingUntil = now + SHELL_AWAIT_NEW_MS
        died.push(...gone)
        debugLog(`[ExplorerWatch] explorer ${gone.join(',')} 已退出`)
      }
      if (known.size === 0 && emptySince === 0) emptySince = now

      // 2) 需要 tasklist 的三种情况：手头没有 pid、在等新进程、到对账时间了
      const awaiting = awaitingUntil > now
      if (known.size === 0 || awaiting || now - lastScan >= SHELL_RESCAN_MS) {
        const pids = await queryExplorerPids()
        if (pids === null) {
          // tasklist 失败：这一轮什么都不改（既不清基线也不下结论），退避后重试。
          // 失败曾被当成「没有 explorer」，查询一恢复就把同一个 explorer 误判成刚重启
          lastScan = now - SHELL_RESCAN_MS + scanBackoff
          scanBackoff = Math.min(scanBackoff * 2, SHELL_RESCAN_MS)
        } else {
          lastScan = now
          scanBackoff = SHELL_SLOW_SCAN_MS
          const fresh = pids.filter(p => !known.has(p))
          if (!baselineDone) {
            // 第一次见到本会话的 explorer：建立基线，不算重启
            if (pids.length) {
              known = new Set(pids)
              baselineDone = true
              debugLog(`[ExplorerWatch] 基线 explorer pid=${pids.join(',')}`)
            }
          } else if (fresh.length && (awaiting || emptySince > 0)) {
            // shell 重启完成：之前有 explorer 退出过（或本会话一度没有 explorer），新的出现了
            debugLog(`[ExplorerWatch] 检测到 explorer 重启(${died.join(',')}→${fresh.join(',')})，自愈窗口`)
            onShellRestarted()
            awaitingUntil = 0
            died = []
          }
          // 只增不减：退出由上面的存活检查负责发现，tasklist 没列出不代表进程没了
          for (const p of pids) known.add(p)
        }
      }
      if (known.size > 0) emptySince = 0
    } catch { /* 本轮异常忽略，下一轮再试 */ }

    // 3) 排下一轮
    const now = Date.now()
    let delay = SHELL_TICK_MS
    if (known.size === 0) delay = scanDelay(now - emptySince)
    else if (awaitingUntil > now) delay = scanDelay(now - (awaitingUntil - SHELL_AWAIT_NEW_MS))
    setTimeout(tick, delay)
  }

  setTimeout(tick, 0)
}

// 检测到 shell 重启后的自愈。新 explorer 进程出现后任务栏还要几秒才建好，所以立即自愈之外，
// 10 秒后再完整补一次；托盘提示文字更容易错过任务栏建成的时机，40 秒后单独再补一次
function onShellRestarted() {
  reRegisterPetWindow('[ExplorerWatch]')
  setTimeout(() => reRegisterPetWindow('[ExplorerWatch] 延迟重申'), EXPLORER_HEAL_REPEAT_MS)
  setTimeout(restoreTrayTooltip, SHELL_TRAY_TIP_MS)
}

// Electron 收到 TaskbarCreated 后会用 ResetIcon() 重新添加托盘图标，但只带回点击回调与
// 图片、不带回提示文字（v41.1.0 的 shell/browser/ui/win/notify_icon.cc 里 ResetIcon 没设
// NIF_TIP）——图标还在、能点，只是悬停不再显示名字（2026-12-02 实测并读源码确认）。
// 重新设一次即可
function restoreTrayTooltip() {
  if (tray && !tray.isDestroyed()) tray.setToolTip('提醒小助手')
}

// explorer 重启后的窗口自愈（任务栏随 explorer 整体重建、桌面合成器重启）。
// 宠物窗口带 WS_EX_TOOLWINDOW（见 createPetWindow 的 type:'toolbar'），重建后的任务栏
// 规则上就不会给它发按钮，所以这里不再翻转 skipTaskbar：hide → show 重建透明窗口的
// 合成表面（修「宠物消失、切常驻也没反应」的半死窗口），bringPetToFront 校准 bounds
// 与置顶，最后幂等重申一次 DeleteTab 兜底；托盘图标的提示文字也要重设（见
// restoreTrayTooltip）。主窗口本应隐藏在托盘、却被任务栏重建翻成「可见+最小化」时一并收回
function reRegisterPetWindow(tag) {
  if (petWindow && !petWindow.isDestroyed()) {
    petWindow.hide()
    petWindow.show()
    petWindow.setSkipTaskbar(true)
    bringPetToFront()
    debugLog(`${tag} 宠物窗口已重建表面并拉回最前`)
  }
  restoreTrayTooltip()
  if (mainWindow && !mainWindow.isDestroyed() && mainWindowHiddenByTray && mainWindow.isVisible()) {
    debugLog(`${tag} 主窗口被任务栏重建翻出，重新隐藏到托盘`)
    mainWindow.hide()
  }
}

// 创建宠物窗口（透明，始终置顶）
function createPetWindow() {
  const workArea = screen.getPrimaryDisplay().workArea
  debugLog(`[PetWindow] init ${JSON.stringify({ ...workArea, scaleFactor: screen.getPrimaryDisplay().scaleFactor })}`)

  petWindow = new BrowserWindow({
    width: workArea.width,
    height: workArea.height,
    x: workArea.x,
    y: workArea.y,
    transparent: true,
    frame: false,
    alwaysOnTop: true,
    // 工具窗口：Windows 上 Electron 据此给窗口加 WS_EX_TOOLWINDOW（实测 exstyle
    // 0x82800A8）。这是让任务栏不给宠物窗口发按钮的唯一持久手段——setSkipTaskbar(true)
    // 底层只是一次性的 ITaskbarList::DeleteTab，窗口上不留标记，而 explorer 几乎每天
    // 崩溃重启、任务栏重建时会重新枚举顶层窗口，给所有可见、无 owner、非 TOOLWINDOW 的
    // 窗口各发一个按钮，宠物窗口就成了点不动的 "Live2D Pet" 幽灵图标（2026-11-26 实锤：
    // 历次幽灵图标都紧跟在 explorer 崩溃之后）。带上 TOOLWINDOW 后从规则上就不进任务栏，
    // 也不进 Alt+Tab
    type: 'toolbar',
    // 先不显示，等 ready-to-show 再 show
    show: false,
    skipTaskbar: true,
    resizable: false,
    focusable: false,
    hasShadow: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false
    }
  })

  if (process.env.NODE_ENV === 'development') {
    petWindow.loadURL('http://localhost:5173/pet.html')
  } else {
    petWindow.loadFile(path.join(__dirname, '../dist/pet.html'))
  }

  // 让透明区域点击穿透（forward:true 允许 mousemove 事件传递）
  petWindow.setIgnoreMouseEvents(true, { forward: true })

  // 窗口已带 WS_EX_TOOLWINDOW（见上方 type:'toolbar'），任务栏本就不会给它发按钮；这里的
  // setSkipTaskbar(true)（底层 DeleteTab）只是幂等兜底，分别在创建后、ready-to-show、
  // show 后 1.5s 各重申一次。注意：BrowserWindow 没有 isSkipTaskbar() getter，调用会抛
  // TypeError 中断后续 createTray（导致托盘图标消失），这里只记录动作与可见性
  //（isVisible 是合法 API）
  petWindow.setSkipTaskbar(true)
  debugLog(`[PetWindow] 创建后 setSkipTaskbar(true)`)

  petWindow.once('ready-to-show', () => {
    petWindow.setSkipTaskbar(true)
    petWindow.show()
    debugLog(`[PetWindow] ready-to-show 已 show，isVisible=${petWindow.isVisible()}`)
    setTimeout(() => {
      if (petWindow && !petWindow.isDestroyed()) {
        petWindow.setSkipTaskbar(true)
        debugLog(`[PetWindow] 兜底重申 setSkipTaskbar(true)，isVisible=${petWindow.isVisible()}`)
      }
    }, 1500)
  })

  // 渲染进程就绪看门狗：若 PET_READY_TIMEOUT 内没收到 pet-renderer-ready，reload 自愈
  armPetReadyWatchdog()

  // 屏幕分辨率/DPI/显示器插拔变化时，把窗口重新铺满到正确工作区（见 refitPetWindow），
  // 同时刷新显示器指纹、标记 screen 模块可信（给开机自启看门狗判断用）。
  // 覆盖：开机自启屏幕迟就绪、运行中改分辨率/缩放、插拔显示器
  const onDisplayChanged = () => {
    displayEventCount++
    store.set(SIG_KEY, currentDisplaySignature())
    refitPetWindow()
  }
  screen.on('display-metrics-changed', onDisplayChanged)
  screen.on('display-added', onDisplayChanged)
  screen.on('display-removed', onDisplayChanged)

  // 动态切换点击穿透：当鼠标在宠物/气泡上时可交互，其他区域穿透
  ipcMain.on('set-pet-interactable', (_event, interactable) => {
    if (petWindow && !petWindow.isDestroyed()) {
      if (interactable) {
        petWindow.setIgnoreMouseEvents(false)
      } else {
        petWindow.setIgnoreMouseEvents(true, { forward: true })
      }
    }
  })

  petWindow.on('closed', () => {
    petWindow = null
  })
}

// 创建托盘图标
function createTray() {
  // 尝试加载图标文件
  let icon
  try {
    icon = nativeImage.createFromPath(iconPath)
    if (icon.isEmpty()) throw new Error('empty')
  } catch {
    // 生成一个简单的 16x16 蓝色圆形图标
    icon = createDefaultIcon()
  }

  tray = new Tray(icon.resize({ width: 16, height: 16 }))
  updateTrayMenu()
  tray.setToolTip('提醒小助手')

  tray.on('click', () => {
    if (mainWindow) mainWindow.show()
  })

  tray.on('double-click', () => {
    if (mainWindow) mainWindow.show()
  })
}

// 生成默认托盘图标（蓝色圆形）
function createDefaultIcon() {
  const size = 32
  const canvas = require('electron').nativeImage.createEmpty()

  // 使用一个简单的 SVG 转换为 PNG
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 ${size} ${size}">
    <circle cx="${size/2}" cy="${size/2}" r="${size/2 - 2}" fill="#409eff" stroke="#fff" stroke-width="1"/>
    <text x="${size/2}" y="${size/2 + 4}" text-anchor="middle" fill="#fff" font-size="14" font-weight="bold">⏰</text>
  </svg>`

  // 用 data URL 创建
  const svgBuffer = Buffer.from(svg)
  return nativeImage.createFromBuffer(svgBuffer)
}

// 更新托盘菜单
function updateTrayMenu() {
  const settings = store.get('settings', {})
  const isPaused = settings.globalPaused || false

  // 计算下一个提醒信息
  const nextInfo = getNextReminderInfo(settings)

  const contextMenu = Menu.buildFromTemplate([
    {
      label: '⏰ 提醒小助手',
      enabled: false
    },
    { type: 'separator' },
    {
      label: isPaused ? '▶ 恢复提醒' : '⏸ 暂停提醒',
      click: () => {
        const s = store.get('settings', {})
        const newPaused = !s.globalPaused
        store.set('settings', { ...s, globalPaused: newPaused })
        if (mainWindow) {
          mainWindow.webContents.send('pause-state-changed', newPaused)
        }
        updateTrayMenu()
      }
    },
    {
      label: '跳到下一个提醒',
      click: () => {
        if (mainWindow) {
          mainWindow.webContents.send('trigger-next-reminder')
        }
      }
    },
    { type: 'separator' },
    {
      label: nextInfo || '无活跃提醒',
      enabled: false
    },
    { type: 'separator' },
    {
      label: '显示主窗口',
      click: () => {
        if (mainWindow) mainWindow.show()
      }
    },
    { type: 'separator' },
    {
      label: '退出',
      click: () => {
        // 标记正在退出：close 事件据此放行（真正关闭），不再 hide 已 null 的窗口
        isQuitting = true
        app.quit()
      }
    }
  ])

  tray.setContextMenu(contextMenu)
}

// 计算下一个提醒信息
function getNextReminderInfo(settings) {
  const reminders = settings.reminders || []
  const enabledReminders = reminders.filter(r => r.enabled)
  if (enabledReminders.length === 0) return null

  let nearest = null
  let nearestTime = Infinity

  const now = Date.now()
  for (const r of enabledReminders) {
    const last = r.lastTriggered ? new Date(r.lastTriggered).getTime() : 0
    const targetMs = r.interval * 60 * 1000
    const remaining = targetMs - (now - last)
    if (remaining < nearestTime) {
      nearestTime = remaining
      nearest = r
    }
  }

  if (!nearest) return null

  const minutesLeft = Math.max(0, Math.ceil(nearestTime / 60000))
  return `${nearest.content} (${minutesLeft}分钟后)`
}

// ===== IPC 通信处理 =====

// 渲染进程诊断日志（打包后 console.log 会丢，渲染进程经此通道写入同一份日志文件）
ipcMain.on('renderer-log', (_event, msg) => {
  debugLog(`[PetRenderer] ${msg}`)
})

// 宠物窗口渲染进程就绪信号（清除就绪看门狗超时）
ipcMain.on('pet-renderer-ready', () => {
  onPetRendererReady()
})

// ===== 自定义标题栏：窗口控制 =====
ipcMain.on('window-minimize', () => {
  if (mainWindow) mainWindow.minimize()
})

ipcMain.on('window-close', () => {
  // 复用下面的 close 事件处理（依 closeToTray 决定隐藏到托盘还是真正关闭）
  if (mainWindow) mainWindow.close()
})

// 获取设置
ipcMain.handle('get-settings', () => {
  return store.get('settings', {
    reminders: [],
    pet: {
      mood: 'normal',
      happiness: 50,
      displayMode: 'always',
      position: { x: 50, y: 0 },
      positions: { left: null, right: null },
      skins: { left: 'default', right: 'default' },
      petScale: 0.3
    },
    globalPaused: false,
    autoLaunch: false,
    closeToTray: true,
    workingHours: {
      enabled: false,
      start: '09:00',
      end: '18:00',
      weekdays: [1, 2, 3, 4, 5]
    },
    idleThreshold: 300,
    reminderDefaults: {
      autoClose: true,
      autoCloseDelay: 30,
      postponeMinutes: 5
    }
  })
})

// 保存设置（深度合并）
ipcMain.handle('save-settings', (_event, newSettings) => {
  const currentSettings = store.get('settings', {})
  const mergedSettings = deepMerge(currentSettings, newSettings)
  store.set('settings', mergedSettings)

  // 更新托盘菜单（可能影响提醒状态）
  if (tray) updateTrayMenu()

  return true
})

// 深度合并工具
function deepMerge(target, source) {
  const result = { ...target }
  for (const key of Object.keys(source)) {
    if (
      source[key] &&
      typeof source[key] === 'object' &&
      !Array.isArray(source[key]) &&
      target[key] &&
      typeof target[key] === 'object' &&
      !Array.isArray(target[key])
    ) {
      result[key] = deepMerge(target[key], source[key])
    } else {
      result[key] = source[key]
    }
  }
  return result
}

// 设置开机自启
ipcMain.handle('set-auto-launch', (_event, enable) => {
  app.setLoginItemSettings({
    openAtLogin: enable,
    openAsHidden: true,
    // Windows 上注入 --hidden，启动时据此静默隐藏主窗口
    args: ['--hidden']
  })
  return true
})

// ===== 主窗口 -> 宠物窗口 =====

// 冒气泡前把宠物窗口拉回最前。两件事一起做：
// 1) refitPetWindow 把窗口重新铺满到当前 workArea——休眠唤醒/锁屏/拔显示器等会让
//    窗口 bounds 与屏幕失配（典型表现：宠物只剩半只、或整只跑到屏幕外、必须退出重启
//    才恢复），而 focusable:false 的窗口无法自愈，这里顺带校准，下次提醒即恢复
// 2) 重新置顶：Windows 的置顶不是一劳永逸，别的置顶窗口弹出/全屏/锁屏/唤醒都可能压下去
function bringPetToFront() {
  if (petWindow && !petWindow.isDestroyed()) {
    refitPetWindow()
    petWindow.setAlwaysOnTop(true, 'screen-saver')
    petWindow.moveTop()
  }
}

ipcMain.on('trigger-reminder', (_event, data) => {
  if (petWindow) {
    bringPetToFront()
    petWindow.webContents.send('pet-message', {
      type: 'trigger-reminder',
      content: data.content,
      reminderId: data.reminderId,
      autoClose: data.autoClose,
      autoCloseDelay: data.autoCloseDelay,
      position: data.position
    })
  }
})

ipcMain.on('set-pet-display-mode', (_event, mode) => {
  if (petWindow) {
    petWindow.webContents.send('pet-message', {
      type: 'set-display-mode',
      mode: mode
    })
  }
})

ipcMain.on('set-pet-skin', (_event, data) => {
  if (petWindow) {
    petWindow.webContents.send('pet-message', {
      type: 'set-skin',
      position: data.position,
      file: data.file
    })
  }
})

ipcMain.on('set-pet-scale', (_event, scale) => {
  if (petWindow) {
    petWindow.webContents.send('pet-message', {
      type: 'set-scale',
      scale: scale
    })
  }
})

ipcMain.on('sync-pet-state', (_event, data) => {
  if (petWindow) {
    petWindow.webContents.send('pet-message', {
      type: 'sync-pet-state',
      happiness: data.happiness,
      mood: data.mood
    })
  }
})

ipcMain.on('preview-reminder', (_event, data) => {
  if (petWindow) {
    bringPetToFront()
    petWindow.webContents.send('pet-message', {
      type: 'preview-reminder',
      position: data.position
    })
  }
})

// 时段问候（工作时段起/止）：转发到宠物窗口，展示为纯消息气泡
ipcMain.on('trigger-greeting', (_event, data) => {
  if (petWindow) {
    bringPetToFront()
    petWindow.webContents.send('pet-message', {
      type: 'greeting',
      content: data.content,
      position: data.position
    })
  }
})

// ===== 宠物窗口 -> 主窗口（用户响应）=====

ipcMain.on('reminder-acknowledged', (_event, reminderId) => {
  if (mainWindow) {
    mainWindow.webContents.send('reminder-response', {
      type: 'acknowledged',
      reminderId
    })
  }
})

ipcMain.on('reminder-postponed', (_event, data) => {
  if (mainWindow) {
    mainWindow.webContents.send('reminder-response', {
      type: 'postponed',
      reminderId: data.reminderId
    })
  }
})

ipcMain.on('reminder-ignored', (_event, reminderId) => {
  if (mainWindow) {
    mainWindow.webContents.send('reminder-response', {
      type: 'ignored',
      reminderId
    })
  }
})

// ===== 空闲检测 =====

ipcMain.handle('get-idle-time', () => {
  return powerMonitor.getSystemIdleTime()
})

// 定期检查空闲状态并推送
let lastIdleState = false

function startIdleMonitor() {
  setInterval(() => {
    const settings = store.get('settings', {})
    const threshold = settings.idleThreshold || 300
    const idleSeconds = powerMonitor.getSystemIdleTime()
    const isIdle = idleSeconds > threshold

    if (isIdle !== lastIdleState) {
      lastIdleState = isIdle
      if (mainWindow) {
        mainWindow.webContents.send('idle-state-changed', isIdle)
      }
    }
  }, 10 * 1000)

  // 用户恢复活动时立即通知
  powerMonitor.on('user-did-become-active', () => {
    lastIdleState = false
    if (mainWindow) {
      mainWindow.webContents.send('idle-state-changed', false)
    }
  })

  // 系统唤醒 / 解锁后，宠物窗口的 bounds 与层级常会失配（典型表现：宠物只剩半只、或
  // 整只消失）。bringPetToFront 校准 bounds + 重新置顶；此外唤醒后 screen 模块的读数
  // 也可能整体陈旧（同开机自启，refit 拿错值空转），所以再跑一轮看门狗——主窗口正被
  // 使用时不重启（免得打断用户），只等 display 事件；否则超时后静默重启自愈
  const onWakeUp = () => {
    bringPetToFront()
    const mainInUse = mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible()
    runDisplayWatchdog('wake', !mainInUse)
  }
  powerMonitor.on('resume', onWakeUp)
  powerMonitor.on('unlock-screen', onWakeUp)
}

// ===== 应用生命周期 =====

app.whenReady().then(() => {
  debugLog(`[App] 启动；日志文件位于 ${path.join(app.getPath('userData'), 'pet-window-debug.log')}`)
  createMainWindow()
  createPetWindow()
  createTray()
  startIdleMonitor()
  startDisplayWatchdog()
  watchExplorerRestart()

  // 设置开机自启
  const settings = store.get('settings', {})
  if (settings.autoLaunch) {
    app.setLoginItemSettings({
      openAtLogin: true,
      openAsHidden: true,
      args: ['--hidden']
    })
  }
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit()
  }
})

app.on('activate', () => {
  if (BrowserWindow.getAllWindows().length === 0) {
    createMainWindow()
  }
})
