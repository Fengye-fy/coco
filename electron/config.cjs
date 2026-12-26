const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { validSerial } = require('./automation/android.cjs');

const DEFAULTS = {
  baseUrl: 'https://api.openai.com/v1',
  model: 'gpt-6-astra',
  maxSteps: 60,
  requestTimeout: 120,
  observationInterval: 60,
  reconnectAttempts: 6,
  smartWait: true,
  observationMode: 'smart',
  androidSerial: '',
  restoreSession: true,
  historyDays: 30,
  inputPrice: 0,
  outputPrice: 0,
};

function normalizeBaseUrl(value) {
  const url = new URL(String(value).trim());
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error('请输入有效的 HTTP(S) API 地址，不包含密钥、查询参数或片段。');
  }
  if (url.protocol === 'http:' && !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) {
    throw new Error('远程 API 地址请使用 HTTPS；本地服务可以使用 HTTP。');
  }
  return url.toString().replace(/\/+$/, '').replace(/\/responses$/, '');
}

function validateSettings(input) {
  const maxSteps = Number(input.maxSteps);
  const requestTimeout = Number(input.requestTimeout);
  const observationInterval = Number(input.observationInterval ?? DEFAULTS.observationInterval);
  const reconnectAttempts = Number(input.reconnectAttempts ?? DEFAULTS.reconnectAttempts);
  if (typeof input.model !== 'string' || !input.model.trim()) throw new Error('请填写模型名称。');
  if (!Number.isInteger(maxSteps) || maxSteps < 1 || maxSteps > 500) throw new Error('最大轮次应为 1–500 的整数。');
  if (!Number.isInteger(requestTimeout) || requestTimeout < 10 || requestTimeout > 600) throw new Error('请求超时应为 10–600 秒。');
  if (!Number.isInteger(observationInterval) || observationInterval < 10 || observationInterval > 3600) throw new Error('长等待观察间隔应为 10–3600 秒的整数。');
  if (!Number.isInteger(reconnectAttempts) || reconnectAttempts < 0 || reconnectAttempts > 20) throw new Error('自动重连次数应为 0–20 的整数。');
  const historyDays = Number(input.historyDays ?? DEFAULTS.historyDays);
  const inputPrice = Number(input.inputPrice ?? 0), outputPrice = Number(input.outputPrice ?? 0);
  const smartWait = input.smartWait ?? DEFAULTS.smartWait, restoreSession = input.restoreSession ?? DEFAULTS.restoreSession;
  const observationMode = input.observationMode ?? DEFAULTS.observationMode;
  const androidSerial = input.androidSerial ?? DEFAULTS.androidSerial;
  if (!['smart', 'text', 'vision'].includes(observationMode)) throw new Error('无效的观察方式。');
  if (androidSerial !== '' && !validSerial(androidSerial)) throw new Error('安卓设备仅支持 127.0.0.1 加端口，留空可关闭。');
  if (typeof smartWait !== 'boolean' || typeof restoreSession !== 'boolean') throw new Error('智能等待与会话恢复必须是开关。');
  if (!Number.isInteger(historyDays) || historyDays < 0 || historyDays > 3650) throw new Error('历史保留天数应为 0–3650 的整数。');
  if (![inputPrice, outputPrice].every(n => Number.isFinite(n) && n >= 0 && n <= 1000000)) throw new Error('模型单价应为每百万 Token 0–1000000 美元。');
  return { baseUrl: normalizeBaseUrl(input.baseUrl), model: input.model.trim(), inputPrice, outputPrice,
    maxSteps, requestTimeout, observationInterval, reconnectAttempts, observationMode, androidSerial, smartWait, restoreSession, historyDays };
}

// Endpoint, model, credentials and prices are per profile. Operational settings are shared.
function splitSettings({ baseUrl, model, inputPrice, outputPrice, ...shared }) {
  return { profile: { baseUrl, model, inputPrice, outputPrice }, shared };
}
function profileName(value, fallback) {
  const name = String(value ?? fallback).trim();
  if (!name || name.length > 48) throw new Error('配置名称应为 1–48 个字。');
  return name;
}
function publicProfile({ id, name, baseUrl, model, inputPrice, outputPrice, key }) {
  return { id, name, baseUrl, model, inputPrice, outputPrice, hasApiKey: Boolean(key) };
}

class ConfigStore {
  constructor(directory, safeStorage) {
    this.directory = directory;
    this.safeStorage = safeStorage;
    this.file = path.join(directory, 'settings.json');
    const { profile, shared } = splitSettings(DEFAULTS);
    this.shared = shared;
    this.profileId = 'default';
    this.profiles = [{ id: this.profileId, name: '默认配置', ...profile, key: '', encryptedKey: '' }];
    this.writeQueue = Promise.resolve();
  }
  async load() {
    await fs.mkdir(this.directory, { recursive: true });
    try {
      const saved = JSON.parse(await fs.readFile(this.file, 'utf8'));
      const legacy = !Array.isArray(saved.profiles);
      // Existing installations did not expire history. Never opt them into deletion on upgrade.
      const common = { ...DEFAULTS, ...saved, historyDays: saved.historyDays ?? (legacy ? 0 : DEFAULTS.historyDays) };
      const entries = legacy ? [{ ...saved, id: 'default', name: '默认配置' }] : saved.profiles;
      const profiles = [];
      for (const entry of entries) {
        if (typeof entry.id !== 'string' || !entry.id || entry.id === 'new' || profiles.some(p => p.id === entry.id)) throw new Error('配置 ID 无效。');
        const { profile } = splitSettings(validateSettings({ ...common, ...entry }));
        const encryptedKey = typeof entry.encryptedKey === 'string' ? entry.encryptedKey : '';
        let key = '';
        if (encryptedKey && this.safeStorage.isEncryptionAvailable()) {
          try { key = this.safeStorage.decryptString(Buffer.from(encryptedKey, 'base64')); }
          catch { console.warn('无法解密一组模型密钥，请在设置中重新填写。'); }
        }
        profiles.push({ ...profile, id: entry.id, name: profileName(entry.name, profile.model), encryptedKey, key });
      }
      if (!profiles.length) throw new Error('缺少模型配置。');
      this.shared = splitSettings(validateSettings(common)).shared;
      this.profiles = profiles;
      this.profileId = profiles.find(p => p.id === saved.profileId)?.id || profiles[0].id;
    } catch (error) {
      if (error.code === 'ENOENT') {
        const historyPresent = await fs.access(path.join(this.directory, 'history.json')).then(() => true, () => false);
        if (historyPresent) this.shared.historyDays = 0;
      } else {
        // Invalid settings should not revert an existing installation to automatic expiration.
        this.shared.historyDays = 0;
        console.warn('无法加载模型设置，请在设置页检查。');
      }
    }
    return this.public();
  }
  profile(id) {
    const entry = this.profiles.find(p => p.id === (id || this.profileId));
    if (!entry) throw new Error('模型配置不存在，请重新选择。');
    return entry;
  }
  public(id) {
    const profile = this.profile(id);
    const { id: profileId, name: profileName, ...fields } = publicProfile(profile);
    return { ...this.shared, ...fields, profileId, profileName, profiles: this.profiles.map(publicProfile),
      encryptionAvailable: this.safeStorage.isEncryptionAvailable() };
  }
  secret(id) {
    const { profiles, hasApiKey, encryptionAvailable, ...settings } = this.public(id);
    return { ...settings, apiKey: this.profile(id).key };
  }
  // Testing and saving must agree even if the user has edited the URL without saving yet.
  resolveTest(input) {
    const existing = input.profileId === 'new' ? null : this.profile(input.profileId);
    const checked = validateSettings({ ...DEFAULTS, ...this.shared, ...existing, ...input });
    const compatible = existing && new URL(existing.baseUrl).origin === new URL(checked.baseUrl).origin;
    const explicitKey = String(input.apiKey || '').trim();
    const apiKey = input.clearApiKey ? '' : explicitKey || (compatible ? existing.key : '');
    return { ...checked, apiKey };
  }
  enqueue(work) {
    const job = this.writeQueue.then(work);
    this.writeQueue = job.catch(() => {});
    return job;
  }
  async commit(shared, profiles, profileId) {
    const data = { ...shared, profileId, profiles: profiles.map(({ key, ...fields }) => fields) };
    const temp = this.file + '.tmp';
    await fs.writeFile(temp, JSON.stringify(data, null, 2), 'utf8');
    await fs.rename(temp, this.file);
    this.shared = shared;
    this.profiles = profiles;
    this.profileId = profileId;
    return this.public();
  }
  save(input) {
    return this.enqueue(async () => {
      const { apiKey: key, ...settings } = this.resolveTest(input);
      const { profile, shared } = splitSettings(settings);
      const existing = input.profileId === 'new' ? null : this.profile(input.profileId);
      const id = existing?.id || randomUUID();
      const name = profileName(input.profileName, existing?.name || profile.model);
      let encryptedKey = '';
      if (key) {
        if (!this.safeStorage.isEncryptionAvailable()) throw new Error('系统加密存储不可用，无法保存 API Key。');
        encryptedKey = existing?.key === key ? existing.encryptedKey : this.safeStorage.encryptString(key).toString('base64');
      } else if (existing?.encryptedKey && !existing.key && !input.clearApiKey && new URL(existing.baseUrl).origin === new URL(profile.baseUrl).origin) {
        // An unavailable OS keyring at startup must not silently erase the saved secret.
        encryptedKey = existing.encryptedKey;
      }
      const updated = { ...profile, id, name, key, encryptedKey };
      const profiles = existing ? this.profiles.map(p => p.id === id ? updated : p) : [...this.profiles, updated];
      return this.commit(shared, profiles, id);
    });
  }
  removeProfile(id) {
    return this.enqueue(() => {
      if (!id || !this.profiles.some(p => p.id === id)) throw new Error('模型配置不存在。');
      if (this.profiles.length <= 1) throw new Error('至少保留一个模型配置。');
      const profiles = this.profiles.filter(p => p.id !== id);
      return this.commit(this.shared, profiles, this.profileId === id ? profiles[0].id : this.profileId);
    });
  }
}

module.exports = { ConfigStore, DEFAULTS, normalizeBaseUrl, validateSettings };
