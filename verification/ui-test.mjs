import { fileURLToPath } from 'node:url'
const { chromium } = await import(process.env.RS_REAUTH_PLAYWRIGHT_MODULE || 'playwright')
import assert from 'node:assert/strict'
import { createTheme, createThemeVars } from '../frontend/node_modules/@codex-proxy/ui/dist/theme/index.js'
import { mkdir, readFile } from 'node:fs/promises'
import { resolve, extname } from 'node:path'
const root = fileURLToPath(new URL('..', import.meta.url))
// Production assets under an HTTP sandbox iframe, with an in-memory mock host only
await mkdir(resolve(root, '.cache/reauth-ui'), { recursive: true })
const browser = await chromium.launch({ headless: true, ...(process.env.RS_REAUTH_CHROMIUM ? { executablePath: process.env.RS_REAUTH_CHROMIUM } : {}), args: ['--no-sandbox'] })
try {
  for (const width of [1440, 390]) {
    const page = await browser.newPage({ viewport: { width, height: 1000 } })
    const errors = []
    page.on('pageerror', e => errors.push(e.message))
    await page.addInitScript(tokens => {
      document.addEventListener('DOMContentLoaded', () => { for (const [key, value] of Object.entries(tokens)) document.documentElement.style.setProperty(key, value) })
      let enabled = true, jobs = []
      const emailRecords = [], emailSecrets = new Map()
      window.__emailRecords = emailRecords
      let emailSuffix = ''
      let automation = { enabled: false, intervalMinutes: 15, cooldownMinutes: 1440, retryCount: 0, allGroups: true, groupIds: [], includeUngrouped: true, statuses: ['error'], allPlans: true, plans: [], enabledOnly: true }
      const account = { id: 'fixture', name: 'fixture', email: 'fixture@example.com', enabled: true, planType: 'free', status: 'error', accessTokenExpiresAt: null, proxy: null, notesValid: true, groups: [{ id: 'g1', name: '测试组' }, { id: 'g2', name: '共享组' }] }
      const accounts = [account, { ...account, id: 'second', email: 'second@example.com', status: 'quota_paused', groups: [{ id: 'g2', name: '共享组' }] }, { ...account, id: 'ungrouped', email: 'ungrouped@example.com', groups: [] }]
      window.__calls = []
      window.codexProxyPlugin = { version: 2, theme: 'light', async request(input) {
        window.__calls.push(input)
        const data = input.body ? JSON.parse(input.body) : {}
        let result
        if (input.path === 'api/accounts') result = { accounts }
        else if (input.path === 'api/jobs') result = { jobs, enabled, automation }
        else if (input.path === 'api/email-changes') result = { records: emailRecords }
        else if (input.path === 'api/email-settings') {
          if (input.method === 'POST') emailSuffix = data.emailSuffix
          result = { emailSuffix }
        }
        else if (input.path === 'api/email-begin') {
          emailRecords.push({ requestId: data.requestId, email: data.email, newEmail: data.newEmail, status: 'running', step: 'email_code', message: '换绑验证码已发送，请输入新邮箱收到的验证码', createdAt: Date.now(), hasCredentials: false, logs: Array.from({ length: 60 }, (_, i) => ({ at: i + 1, message: `阶段 ${i} · 收到响应 · HTTP 200 · 耗时 ms 123` })) })
          emailSecrets.set(data.requestId, `${data.newEmail}----${data.password}----${data.totpSecret}`)
          result = { records: emailRecords }
        }
        else if (input.path === 'api/email-code') {
          const record = emailRecords.find(r => r.requestId === data.requestId)
          record.status = 'success'; record.step = 'email_verify'; record.message = '邮箱换绑成功，新邮箱、原密码与原 2FA 密钥已保存'; record.hasCredentials = true
          result = { records: emailRecords }
        }
        else if (input.path === 'api/email-reveal') result = { credentials: emailSecrets.get(data.requestId) }
        else if (input.path === 'api/email-delete') {
          emailRecords.splice(emailRecords.findIndex(r => r.requestId === data.requestId), 1); emailSecrets.delete(data.requestId)
          result = { records: emailRecords }
        }
        else if (input.path === 'api/config') {
          if (window.__failConfig) throw new Error('保存开关失败')
          enabled = data.enabled
          if (data.automation) automation = data.automation
          if (!enabled) for (const j of jobs) { j.status = 'cancelled'; j.finishedAt = 2 }
          result = { enabled, automation }
        }
        else if (input.path === 'api/logout') {
          jobs.push(...data.accountIds.map(id => ({ requestId: `${data.requestId}:${id}`, accountId: id, kind: 'logout', status: 'queued', step: 'queued', message: '', startedAt: null, finishedAt: null }))); result = { jobs }
        }
        else if (input.path === 'api/submit') {
          jobs = [{ requestId: `${data.requestId}:fixture`, accountId: 'fixture', status: 'queued', step: 'queued', message: '', startedAt: null, finishedAt: null }]
          result = { jobs }
        }
        else if (input.path === 'api/options') result = { groups: [{ id: 'g1', name: '测试组' }], proxies: [{ id: 'p1', name: '测试代理', endpoint: 'http://127.0.0.1:21001', enabled: true, hasAuthentication: true, accountCount: 0 }] }
        else if (input.path === 'api/import') {
          jobs.push({ requestId: `${data.requestId}:import`, label: data.email, accountId: '', kind: 'import', status: 'running', step: 'import_phone', message: '', startedAt: 1, finishedAt: null }); result = { jobs }
        }
        else if (input.path === 'api/import-phone') {
          const job = jobs.find(j => j.requestId === data.requestId)
          if (data.action === 'send' && !data.attempt) {
            job.smsError = 'HTTP 400 · phone_number_invalid · This phone number is invalid.'
            job.phoneAttempt = 1
          } else if (data.action === 'send') {
            delete job.smsError
            delete job.phoneAttempt
            job.step = 'import_sms_code'
          }
          else Object.assign(job, { accountId: 'imported-account', status: 'success', step: 'success', message: '账号已导入 CPR，参数校验通过', finishedAt: 2, logs: [{ at: 1, message: '授权确认 · 收到响应 · HTTP 200' }] })
          result = { ok: true }
        }
        else if (input.path === 'api/import-batch') {
          jobs.push(...data.accounts.map((a, i) => ({ requestId: `${data.requestId}:import:${i}`, label: a.email, accountId: `batch-account-${i}`, kind: 'import', status: 'success', step: 'success', message: '账号已导入 CPR，参数校验通过', startedAt: 1, finishedAt: 2 }))); result = { jobs }
        }
        else if (input.path === 'api/tick') {
          for (const j of jobs.filter(j => j.kind === 'logout' && j.status === 'queued')) { j.status = 'success'; j.step = 'logged_out'; j.message = '上游已确认退出所有登录，已停止调度'; j.startedAt = 1; j.finishedAt = 2; j.logs = [{ at: 1, message: '退出所有登录 · 发起请求 · POST' }, { at: 2, message: '退出所有登录 · 收到响应 · HTTP 200' }]; accounts.find(a => a.id === j.accountId).enabled = false }
          result = { ok: true }
        }
        else throw Error('Unexpected route')
        return { status: 200, contentType: 'application/json', body: new TextEncoder().encode(JSON.stringify(result)).buffer }
      } }
    }, { ...createThemeVars(createTheme({ scheme: 'light' }).tokens), '--z-font-family': 'system-ui, sans-serif', '--z-font-family-code': 'monospace' })
    await page.route('http://plugin.test/**', async route => {
      const url = new URL(route.request().url())
      if (url.pathname === '/host.html') return route.fulfill({ contentType: 'text/html', body: '<iframe src="/" sandbox="allow-scripts" style="width:100%;height:970px;border:0"></iframe>' })
      const file = resolve(root, 'frontend/dist', url.pathname === '/' ? 'index.html' : '.' + url.pathname)
      await route.fulfill({ body: await readFile(file), contentType: { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css' }[extname(file)] })
    })
    await page.goto('http://plugin.test/host.html')
    const scope = page.frameLocator('iframe')
    const child = page.frames().find(f => f !== page.mainFrame())
    await scope.getByText('插件已开启', { exact: true }).waitFor()
    await scope.getByText('直连（不使用代理）', { exact: true }).first().waitFor()
    await scope.getByText('额度暂停', { exact: true }).first().waitFor()
    const directReauth = scope.getByRole('button', { name: '重新授权 fixture@example.com', exact: true })
    assert.equal(await directReauth.isEnabled(), true)
    await directReauth.click()
    const reauthDialog = scope.getByRole('dialog', { name: '确认重新授权', exact: true })
    await reauthDialog.getByRole('button', { name: '取消', exact: true }).click()
    assert.equal(await child.evaluate(() => window.__calls.filter(c => c.path === 'api/submit').length), 0)
    for (const scheme of ['dark', 'light']) {
      const colors = await child.evaluate(({ scheme, tokens }) => {
        for (const [key, value] of Object.entries(tokens)) document.documentElement.style.setProperty(key, value)
        window.codexProxyPlugin.theme = scheme
        window.dispatchEvent(new Event('codex-proxy-themechange'))
        const root = document.documentElement
        const text = getComputedStyle(root).getPropertyValue('--z-color-text').trim()
        const probe = document.createElement('span')
        probe.style.color = text
        document.body.append(probe)
        const expected = getComputedStyle(probe).color
        probe.remove()
        return { theme: root.dataset.theme, text, expected, actual: getComputedStyle(root).color }
      }, { scheme, tokens: createThemeVars(createTheme({ scheme }).tokens) })
      assert.equal(colors.theme, scheme)
      assert.ok(colors.text)
      assert.equal(colors.actual, colors.expected, `Host ${scheme} theme must reach plugin styles`)
    }
    const chooseGroup = async label => {
      await scope.getByRole('combobox', { name: '账号分组筛选', exact: true }).click()
      await scope.getByRole('option', { name: label, exact: true }).click()
    }
    await chooseGroup('测试组（1）')
    assert.equal(await scope.getByText('fixture@example.com', { exact: true }).count(), 1)
    assert.equal(await scope.getByText('second@example.com', { exact: true }).count(), 0)
    await chooseGroup('共享组（2）')
    assert.equal(await scope.getByText('fixture@example.com', { exact: true }).count(), 1)
    assert.equal(await scope.getByText('second@example.com', { exact: true }).count(), 1)
    await chooseGroup('未分组（1）')
    assert.equal(await scope.getByText('ungrouped@example.com', { exact: true }).count(), 1)
    assert.equal(await scope.getByText('fixture@example.com', { exact: true }).count(), 0)
    await chooseGroup('全部分组（3）')
    const logoutButton = scope.getByRole('button', { name: '退出所有登录 fixture@example.com', exact: true })
    await logoutButton.click()
    const dialog = scope.getByRole('dialog', { name: '确认退出所有登录', exact: true })
    await dialog.getByRole('button', { name: '取消', exact: true }).click()
    assert.equal(await child.evaluate(() => window.__calls.filter(c => c.path === 'api/logout').length), 0)
    await logoutButton.click()
    await dialog.getByRole('button', { name: '确认退出并停止调度', exact: true }).click()
    await scope.getByText('已退出', { exact: true }).first().waitFor()
    await dialog.waitFor({ state: 'hidden' })
    const logoutBody = await child.evaluate(() => JSON.parse(window.__calls.find(c => c.path === 'api/logout').body))
    assert.deepEqual(logoutBody.accountIds, ['fixture']); assert.equal(logoutBody.confirmation, 'logout_all_and_disable')
    assert.deepEqual(Object.keys(logoutBody).sort(), ['accountIds', 'confirmation', 'requestId'])
    const logoutBounds = await logoutButton.boundingBox()
    const reauthBounds = await scope.getByRole('button', { name: '重新授权 fixture@example.com', exact: true }).boundingBox()
    assert.ok(Math.abs(logoutBounds.y + logoutBounds.height / 2 - reauthBounds.y - reauthBounds.height / 2) < 2, 'Account actions must share a row')
    await scope.getByRole('button', { name: '查看日志', exact: true }).first().click()
    const logDialog = scope.getByRole('dialog', { name: '任务详细日志', exact: true })
    const logText = logDialog.getByLabel('任务详细日志', { exact: true })
    await logText.waitFor()
    assert.match(await logText.innerText(), /收到响应.*HTTP 200/)
    await logText.click(); await page.keyboard.press('Escape'); await logDialog.waitFor({ state: 'hidden' })
    await page.screenshot({ path: resolve(root, `.cache/reauth-ui/accounts-${width}.png`), fullPage: true, animations: 'disabled' })
    await scope.getByRole('button', { name: '参数配置', exact: true }).click()
    await scope.getByRole('button', { name: '保存配置', exact: true }).waitFor()
    const toggleSize = await scope.getByRole('switch', { name: '开启自动重新授权', exact: true }).locator('..').boundingBox()
    assert.ok(toggleSize.width < 250, `Switch stretched: ${toggleSize.width}`)
    await scope.getByRole('switch', { name: '开启自动重新授权', exact: true }).locator('..').click()
    await scope.getByRole('checkbox', { name: '全部分组（包含未分组）', exact: true }).locator('..').click()
    await scope.getByRole('checkbox', { name: '测试组', exact: true }).locator('..').click()
    await scope.getByRole('checkbox', { name: '未分组', exact: true }).locator('..').click()
    await scope.getByRole('checkbox', { name: '全部订阅', exact: true }).locator('..').click()
    await scope.getByRole('checkbox', { name: 'Free', exact: true }).locator('..').click()
    await scope.getByRole('spinbutton', { name: '扫描间隔（分钟）', exact: true }).fill('30')
    await scope.getByLabel('同一账号冷却时间（分钟）', { exact: true }).fill('1')
    await scope.getByLabel('网络重试次数', { exact: true }).fill('2')
    await scope.getByRole('button', { name: '保存配置', exact: true }).click()
    await scope.getByText('配置已保存', { exact: true }).waitFor()
    const savedConfig = await child.evaluate(() => JSON.parse(window.__calls.filter(c => c.path === 'api/config').at(-1).body).automation)
    assert.deepEqual(savedConfig, { enabled: true, intervalMinutes: 30, cooldownMinutes: 1, retryCount: 2, allGroups: false, groupIds: ['g1'], includeUngrouped: false, statuses: ['error'], allPlans: false, plans: ['free'], enabledOnly: true })
    await page.screenshot({ path: resolve(root, `.cache/reauth-ui/config-${width}.png`), fullPage: true })
    await scope.getByRole('button', { name: '账号导入', exact: true }).click()
    assert.equal(await scope.getByLabel('导入手机验证').count(), 0)
    assert.equal(await scope.getByLabel('导入工作区 ID', { exact: true }).getAttribute('placeholder'), '留空默认使用返回列表中的首个工作区')
    assert.ok((await scope.getByLabel('导入账号模型列表').inputValue()).split('\n').includes('gpt-6.3-astra'))
    const pastedEmail = 'fixture+import@icloud.com', pastedPassword = 'fixture&password@@ value ', pastedSecret = 'GEZDGNBVGY3TQOJQ'
    assert.equal(await scope.getByRole('spinbutton', { name: '导入账号权重', exact: true }).inputValue(), '5')
    assert.equal(await scope.getByRole('switch', { name: '导入完成后启用调度', exact: true }).isChecked(), true)
    assert.equal(await scope.getByRole('checkbox', { name: '将登录资料保存到 CPR 账号备注，供后续自动重新授权使用', exact: true }).isChecked(), true)
    const paste = async (label, value) => scope.getByLabel(label, { exact: true }).evaluate((element, text) => {
      const clipboardData = new DataTransfer(); clipboardData.setData('text/plain', text)
      element.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }))
    }, value)
    for (const label of ['粘贴登录资料', '导入账号邮箱']) {
      for (const [prefix, suffix] of [['', ''], ['', ' '], [' \r\n', '\r\n\t\u00a0']]) {
        await paste(label, `${prefix}${pastedEmail}----${pastedPassword}----${pastedSecret}${suffix}`)
        assert.equal(await scope.getByLabel('导入账号邮箱', { exact: true }).inputValue(), pastedEmail)
        assert.equal(await scope.getByLabel('导入账号密码', { exact: true }).inputValue(), pastedPassword)
        assert.equal(await scope.getByLabel('导入账号 2FA 密钥', { exact: true }).inputValue(), pastedSecret)
        assert.equal(await scope.getByText('登录资料已填入，请核对后导入', { exact: true }).isVisible(), true)
      }
    }
    for (const invalid of [`${pastedEmail}----bad----not-base32!`, `${pastedEmail}----bad\npassword----${pastedSecret}`, `${pastedEmail}----bad----${pastedSecret}\r\nother@example.com----bad----${pastedSecret}`]) {
      await paste('粘贴登录资料', invalid)
      await scope.getByRole('alert').filter({ hasText: '粘贴格式无效' }).waitFor()
      assert.equal(await scope.getByLabel('导入账号密码', { exact: true }).inputValue(), pastedPassword)
    }
    await paste('粘贴登录资料', `${pastedEmail}----${pastedPassword}----${pastedSecret}`)
    await scope.getByRole('checkbox', { name: '测试组', exact: true }).locator('..').click()
    await scope.getByRole('combobox', { name: '导入账号出站代理', exact: true }).click()
    await scope.getByRole('option', { name: '测试代理 · http://127.0.0.1:21001', exact: true }).click()
    await scope.getByText('CPR 自动处理代理认证，无需绑定账号或填写密码').waitFor()
    assert.equal(await scope.getByLabel('代理密码', { exact: true }).count(), 0)
    const manualProxy = scope.getByRole('checkbox', { name: '本次登录手动填写代理认证' }).locator('..')
    await manualProxy.click()
    await scope.getByLabel('代理密码', { exact: true }).fill('discard-me')
    await manualProxy.click()
    await scope.getByRole('button', { name: '登录并导入 CPR', exact: true }).click()
    await scope.getByText('导入任务已提交，可在下方查看进度', { exact: true }).waitFor()
    assert.equal(await scope.getByLabel('导入账号密码', { exact: true }).inputValue(), '')
    assert.equal(await scope.getByLabel('导入账号 2FA 密钥', { exact: true }).inputValue(), '')
    const imported = await child.evaluate(() => JSON.parse(window.__calls.find(c => c.path === 'api/import').body))
    assert.equal(imported.outboundProxyId, 'p1'); assert.equal(imported.loginProxyUrl, '')
    assert.equal(imported.email, pastedEmail); assert.equal(imported.password, pastedPassword); assert.equal(imported.totpSecret, pastedSecret)
    assert.equal(imported.settings.weight, 5); assert.equal(imported.settings.enabled, true); assert.equal(imported.workspaceId, '')
    assert.deepEqual(imported.settings.groupIds, ['g1']); assert.equal(imported.saveLoginNotes, true); assert.equal(imported.transport, 'prefer_websocket')
    const phone = scope.getByLabel('导入验证手机号')
    const sms = scope.getByLabel('六位短信验证码')
    const send = scope.getByRole('button', { name: '发送短信验证码' })
    await phone.waitFor()
    assert.equal(await sms.count(), 0)
    const phoneBox = await phone.boundingBox(), emailBox = await scope.getByLabel('导入账号邮箱').boundingBox()
    assert.ok(width > 920 ? phoneBox.x > emailBox.x + emailBox.width : phoneBox.y < emailBox.y)
    await phone.fill('1234')
    assert.equal(await send.isDisabled(), true)
    await phone.fill('+1 202 555 0123')
    await send.click()
    const rejected = scope.getByRole('alert').filter({ hasText: 'This phone number is invalid.' })
    await rejected.waitFor()
    assert.match(await rejected.innerText(), /HTTP 400.*phone_number_invalid/)
    assert.equal(await sms.count(), 0)
    assert.equal(await phone.inputValue(), '')
    const retry = scope.getByRole('button', { name: '换号重试', exact: true })
    assert.equal(await retry.isDisabled(), true)
    await phone.fill('+1 202 555 0145')
    await retry.click()
    await sms.waitFor()
    assert.equal(await rejected.count(), 0)
    assert.equal(await phone.count(), 0)
    const verify = scope.getByRole('button', { name: '验证并继续导入' })
    await sms.fill('12345')
    assert.equal(await verify.isDisabled(), true)
    await sms.fill('012345')
    await verify.click()
    await sms.waitFor({ state: 'detached' })
    assert.deepEqual(await child.evaluate(() => window.__calls.filter(c => c.path === 'api/import-phone').map(c => JSON.parse(c.body))), [
      { requestId: `${imported.requestId}:import`, action: 'send', value: '+12025550123' },
      { requestId: `${imported.requestId}:import`, action: 'send', value: '+12025550145', attempt: 1 },
      { requestId: `${imported.requestId}:import`, action: 'verify', value: '012345' }
    ])
    await scope.getByText('详细日志（1）', { exact: true }).click()
    const importLog = scope.getByLabel('任务详细日志', { exact: true })
    await importLog.waitFor(); assert.match(await importLog.innerText(), /授权确认.*HTTP 200/)
    assert.ok(!(await importLog.innerText()).includes(pastedPassword))
    await scope.getByRole('checkbox', { name: '批量导入（一行一个账号）', exact: true }).locator('..').click()
    const batchInput = scope.getByLabel('批量登录资料', { exact: true })
    const firstLine = `batch-first@example.com---- batch password ----${pastedSecret}`
    await batchInput.fill(`${firstLine}\ninvalid-row`)
    await scope.getByRole('button', { name: '批量登录并导入 CPR', exact: true }).click()
    await scope.getByRole('alert').filter({ hasText: '第 2 行格式无效' }).waitFor()
    assert.equal(await child.evaluate(() => window.__calls.filter(c => c.path === 'api/import-batch').length), 0)
    await batchInput.fill(`\r\n${firstLine}\r\n\r\nbatch-second@example.com----second-password----${pastedSecret}\n`)
    await scope.getByRole('button', { name: '批量登录并导入 CPR', exact: true }).click()
    await scope.getByText('2 个导入任务已排队，可在下方逐项查看进度', { exact: true }).waitFor()
    assert.equal(await batchInput.inputValue(), '')
    const batchPayload = await child.evaluate(() => JSON.parse(window.__calls.find(c => c.path === 'api/import-batch').body))
    assert.equal(batchPayload.accounts.length, 2); assert.equal(batchPayload.accounts[0].password, ' batch password ')
    assert.deepEqual(batchPayload.accounts.map(a => a.name), ['batch-first@example.com', 'batch-second@example.com'])
    for (const a of batchPayload.accounts) { assert.equal(a.workspaceId, ''); assert.deepEqual(a.settings.groupIds, ['g1']); assert.equal('line' in a, false) }
    await scope.getByText('batch-first@example.com', { exact: true }).waitFor()
    await scope.getByText('batch-second@example.com', { exact: true }).waitFor()
    assert.ok(!(await scope.getByRole('region', { name: '账号导入', exact: true }).innerText()).includes('batch password'))
    const size = await child.evaluate(() => ({ width: document.documentElement.clientWidth, scroll: document.documentElement.scrollWidth }))
    assert.ok(size.scroll <= size.width + 1, JSON.stringify(size)); assert.deepEqual(errors, [])
    await page.screenshot({ path: resolve(root, `.cache/reauth-ui/import-${width}.png`), fullPage: true })
    console.log(`PASS group filters, logout confirmation, config save and import payload/secret clearing at ${width}px`)
    await scope.getByRole('button', { name: '账户邮箱换绑', exact: true }).click()
    await scope.getByRole('button', { name: '登录并发送换绑验证码', exact: true }).waitFor({ state: 'visible' })
    await scope.getByLabel('换绑邮箱后缀', { exact: true }).fill(' @BB.COM ')
    await scope.getByRole('button', { name: '保存邮箱后缀', exact: true }).click()
    await scope.getByText('邮箱后缀已保存为 bb.com', { exact: true }).waitFor()
    await scope.getByLabel('换绑原邮箱', { exact: true }).fill('abc@icloud.com')
    assert.equal(await scope.getByLabel('换绑新邮箱', { exact: true }).inputValue(), 'abc@bb.com')
    await scope.getByRole('button', { name: '账号重新授权', exact: true }).click()
    await scope.getByRole('button', { name: '账户邮箱换绑', exact: true }).click()
    await scope.getByLabel('换绑邮箱后缀', { exact: true }).waitFor()
    await scope.getByLabel('换绑原邮箱', { exact: true }).fill('abc+tag@icloud.com')
    await scope.getByText('已保存：bb.com', { exact: true }).waitFor()
    assert.equal(await scope.getByLabel('换绑新邮箱', { exact: true }).inputValue(), 'abc+tag@bb.com')
    await paste('粘贴换绑登录资料', `old@example.com---- private password ----${pastedSecret}`)
    assert.equal(await scope.getByLabel('换绑原邮箱', { exact: true }).inputValue(), 'old@example.com')
    assert.equal(await scope.getByLabel('换绑账号密码', { exact: true }).inputValue(), ' private password ')
    assert.equal(await scope.getByLabel('换绑新邮箱', { exact: true }).inputValue(), 'old@bb.com')
    await scope.getByLabel('换绑新邮箱', { exact: true }).fill('new@example.com')
    await scope.getByRole('combobox', { name: '换绑代理选择', exact: true }).click()
    await scope.getByRole('option', { name: '测试代理 · http://127.0.0.1:21001', exact: true }).click()
    await scope.getByRole('combobox', { name: '换绑代理选择', exact: true }).click()
    await scope.getByRole('option', { name: '手动输入代理', exact: true }).click()
    await scope.getByLabel('换绑 IP 代理', { exact: true }).fill('socks5://fixture:pass@127.0.0.1:21001')
    await scope.getByRole('button', { name: '登录并发送换绑验证码', exact: true }).click()
    await scope.getByLabel('邮箱验证码', { exact: true }).waitFor()
    const changeBody = await child.evaluate(() => JSON.parse(window.__calls.find(c => c.path === 'api/email-begin').body))
    assert.equal(changeBody.newEmail, 'new@example.com'); assert.equal(changeBody.proxyUrl, 'socks5://fixture:pass@127.0.0.1:21001')
    await scope.getByRole('button', { name: '账号重新授权', exact: true }).click()
    await scope.getByRole('button', { name: '账户邮箱换绑', exact: true }).click()
    await scope.getByLabel('邮箱验证码', { exact: true }).fill('445566')
    await scope.getByRole('button', { name: '确认换绑并保存资料', exact: true }).click()
    await scope.getByText('换绑成功 ·', { exact: false }).first().waitFor()
    assert.equal(await scope.getByLabel('换绑账号密码', { exact: true }).inputValue(), '')
    assert.equal(await scope.getByLabel('换绑账号 2FA 密钥', { exact: true }).inputValue(), '')
    assert.ok(!(await scope.getByRole('region', { name: '账户邮箱换绑', exact: true }).innerText()).includes('private password'))
    assert.equal(await child.evaluate(() => window.__calls.filter(c => c.path === 'api/email-reveal').length), 0)
    const panelLayout = await child.evaluate(() => {
      const panels = [...document.querySelectorAll('.email-panel')].map(e => e.getBoundingClientRect().toJSON())
      const form = document.querySelector('.email-form-column').getBoundingClientRect().toJSON()
      const scrolls = [...document.querySelectorAll('.email-panel-scroll')].map(e => ({ height: e.clientHeight, scroll: e.scrollHeight, overflow: getComputedStyle(e).overflowY }))
      return { panels, form, scrolls }
    })
    assert.equal(panelLayout.panels.length, 2)
    assert.ok(panelLayout.panels.every(p => p.height > 390 && p.height < 500))
    assert.equal(panelLayout.scrolls[0].overflow, 'auto'); assert.ok(panelLayout.scrolls[0].scroll > panelLayout.scrolls[0].height)
    if (width === 1440) { assert.ok(panelLayout.panels[0].x > panelLayout.form.x); assert.ok(panelLayout.panels[0].width <= 430) }
    await child.evaluate(() => { const r = window.__emailRecords[0]; window.__emailRecords.push({ ...r, requestId: 'older-attempt', status: 'failed', hasCredentials: false, createdAt: r.createdAt - 1000, logs: [{ at: 1, message: '历史失败阶段 · HTTP 403' }] }) })
    await scope.getByRole('button', { name: '刷新记录', exact: true }).click()
    assert.equal(await scope.getByLabel('换绑记录列表', { exact: true }).locator('article').count(), 1)
    await scope.getByRole('combobox', { name: 'old@example.com 的尝试记录', exact: true }).click()
    await scope.getByRole('option', { name: /未完成/ }).click()
    await scope.getByText('历史失败阶段 · HTTP 403', { exact: false }).waitFor()
    await scope.getByRole('button', { name: '删除记录', exact: true }).click()
    await scope.getByRole('dialog', { name: '删除换绑记录', exact: true }).getByRole('button', { name: '确认删除', exact: true }).click()
    await scope.getByRole('button', { name: '查看已保存资料', exact: true }).click()
    assert.equal(await scope.getByLabel('已保存换绑资料', { exact: true }).inputValue(), `new@example.com---- private password ----${pastedSecret}`)
    await scope.getByRole('button', { name: '隐藏资料', exact: true }).click()
    await scope.getByRole('button', { name: '删除记录', exact: true }).click()
    await scope.getByRole('dialog', { name: '删除换绑记录', exact: true }).getByRole('button', { name: '确认删除', exact: true }).click()
    await scope.getByText('暂无换绑记录', { exact: true }).waitFor()
    await scope.getByLabel('换绑邮箱后缀', { exact: true }).fill('')
    await scope.getByRole('button', { name: '保存邮箱后缀', exact: true }).click()
    await scope.getByText('邮箱后缀已清除，新邮箱可手动填写', { exact: true }).waitFor()
    const emailSize = await child.evaluate(() => ({ width: document.documentElement.clientWidth, scroll: document.documentElement.scrollWidth }))
    assert.ok(emailSize.scroll <= emailSize.width + 1, JSON.stringify(emailSize)); assert.deepEqual(errors, [])
    console.log(`PASS email change paste, proxy, manual code, session resume, saved credential reveal/hide/delete at ${width}px`)

    await page.close()
  }
} catch (error) { for (const p of browser.contexts().flatMap(c => c.pages())) { await p.screenshot({ path: resolve(root, '.cache/reauth-ui/failure.png'), fullPage: true }).catch(() => {}); console.log(await p.frames().at(-1).locator('body').innerText().catch(() => 'no page')) } throw error } finally { await browser.close() }
