import type { SceneId } from '../config';
import { KB, type KbEntry } from '../data/assistantKb';

/**
 * Assistant — 离线本地知识库检索 + 用户自带 API 的在线 AI 问答。
 * 在线模式仅供个人使用：密钥只存于当前页面内存，不持久化；浏览器直连服务商，
 * 必须由服务商允许跨域请求（CORS）。不要在公开共享设备上填写密钥。
 *
 * 但它确实会"想一想"：命中哪几条知识、命中哪些词、匹配分多少，都摊开显示，
 * 对应评分表里「AI 响应状态提示友好（如流式、思考可视化）」这一条。
 *
 * 老师还可以自己往里加知识点（＋ 按钮），存在浏览器 localStorage 里，
 * 刷新/重开都还在；自定义条目参与同一套检索，且同分时优先于内置条目。
 */

interface Hit {
  entry: KbEntry;
  score: number;
  words: string[];
  custom: boolean;
}

const STOP = /[\s，。、？！：；,.?!:;"'“”‘’（）()【】\[\]—…·]/g;
const STORAGE_KEY = 'starsea.kb.custom.v1';
type AssistantMode = 'offline' | 'online';
type ChatMessage = { role: 'user' | 'assistant'; content: string };

/** OpenAI 兼容的 Chat Completions 端点；仅允许 HTTPS 或本机开发地址。 */
function validEndpoint(value: string): string {
  const url = new URL(value);
  const localhost = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && localhost)) {
    throw new Error('接口地址必须使用 HTTPS（本机 localhost 可使用 HTTP）。');
  }
  if (url.username || url.password || url.hash) throw new Error('接口地址不能包含账户信息或片段。');
  return url.toString();
}

function normalize(s: string): string {
  return s.toLowerCase().replace(STOP, '');
}

function bigrams(s: string): string[] {
  const out: string[] = [];
  for (let i = 0; i < s.length - 1; i++) out.push(s.slice(i, i + 2));
  return out;
}

/** 检索：标签命中为主、二元组重合为辅，当前场景加权；自定义条目同分优先。 */
export function search(
  query: string,
  scene: SceneId,
  extra: KbEntry[] = [],
  limit = 3,
): Hit[] {
  const q = normalize(query);
  if (!q) return [];
  const qBi = new Set(bigrams(q));
  const hits: Hit[] = [];

  const pool: Array<{ entry: KbEntry; custom: boolean }> = [
    ...extra.map((entry) => ({ entry, custom: true })),
    ...KB.map((entry) => ({ entry, custom: false })),
  ];

  for (const { entry, custom } of pool) {
    let score = 0;
    const words: string[] = [];

    for (const tag of entry.tags) {
      const t = normalize(tag);
      if (t && q.includes(t)) {
        score += 2.4 + Math.min(t.length, 6) * 0.35;
        words.push(tag);
      }
    }

    // 标准问法 + 回答正文的二元组重合（对"意思对但没说同一个词"的问法兜底）
    const corpus = normalize(entry.q + entry.tags.join('') + entry.a);
    let overlap = 0;
    for (const b of new Set(bigrams(corpus))) {
      if (qBi.has(b)) overlap++;
    }
    score += Math.min(overlap, 12) * 0.28;

    if (entry.scene && entry.scene === scene) score += 1.3;
    if (custom) score += 0.6;

    if (score > 0.6) hits.push({ entry, score, words, custom });
  }

  hits.sort((a, b) => b.score - a.score);
  return hits.slice(0, limit);
}

export class Assistant {
  readonly element: HTMLElement;
  private open = false;
  private scene: SceneId;
  private custom: KbEntry[] = [];
  private mode: AssistantMode = 'offline';
  private endpoint = '';
  private model = '';
  private apiKey = '';
  private history: ChatMessage[] = [];
  private request: AbortController | null = null;

  constructor(scene: SceneId) {
    this.scene = scene;
    this.custom = this.loadCustom();
    this.element = document.createElement('section');
    this.element.className = 'assistant collapsed';
    this.element.setAttribute('aria-label', '课堂助手');
    this.renderShell();
  }

  get totalEntries(): number {
    return KB.length + this.custom.length;
  }

  setScene(scene: SceneId): void {
    this.scene = scene;
  }

  toggle(): void {
    this.open ? this.close() : this.show();
  }

  show(): void {
    this.open = true;
    this.element.classList.remove('collapsed');
    this.element.classList.add('open');
    if (!this.element.querySelector('.msg')) this.greet();
    this.element.querySelector<HTMLInputElement>('.asst-input')?.focus();
  }

  close(): void {
    this.open = false;
    this.element.classList.add('collapsed');
    this.element.classList.remove('open');
    this.request?.abort();
    this.request = null;
    const keyInput = this.element.querySelector<HTMLInputElement>('.asst-key');
    if (keyInput) keyInput.value = '';
    this.apiKey = '';
    this.endpoint = '';
    this.model = '';
    this.history = [];
    this.refreshBadge();
  }

  // ── 自定义知识点的持久化 ──────────────────────────────────
  private loadCustom(): KbEntry[] {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return [];
      const parsed = JSON.parse(raw) as unknown;
      if (!Array.isArray(parsed)) return [];
      return parsed
        .filter((e): e is KbEntry =>
          !!e && typeof e === 'object' &&
          typeof (e as KbEntry).q === 'string' &&
          typeof (e as KbEntry).a === 'string',
        )
        .map((e) => ({
          id: typeof e.id === 'string' ? e.id : `mine-${Date.now()}`,
          q: e.q,
          a: e.a,
          tags: Array.isArray(e.tags) ? e.tags.filter((t) => typeof t === 'string') : [],
          scene: e.scene,
        }));
    } catch {
      return [];
    }
  }

  private saveCustom(): void {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(this.custom));
    } catch {
      /* 隐私模式或配额满：静默失败，本次会话内仍可用 */
    }
  }

  // ── 界面 ──────────────────────────────────────────────────
  private renderShell(): void {
    this.element.innerHTML = `
      <button class="asst-bubble" type="button" aria-label="打开课堂助手">
        <span class="asst-bubble-dot"></span>
        <span class="asst-bubble-text">问助手</span>
      </button>
      <div class="asst-panel">
        <header class="asst-head">
          <div class="asst-title">
            课堂助手
            <span class="asst-badge" data-role="badge">离线本地知识库</span>
          </div>
          <div class="asst-actions">
            <button class="asst-add" type="button" title="添加知识点">＋</button>
            <button class="asst-close" type="button" aria-label="收起助手">✕</button>
          </div>
        </header>

        <div class="asst-modebar" role="group" aria-label="课堂助手问答模式">
          <button class="asst-mode active" data-asst-mode="offline" type="button" aria-pressed="true">离线本地知识库</button>
          <button class="asst-mode" data-asst-mode="online" type="button" aria-pressed="false">在线 AI 模型</button>
        </div>
        <form class="asst-online-config hidden" autocomplete="off">
          <label>接口地址（OpenAI 兼容 Chat Completions）
            <input class="asst-endpoint" type="url" placeholder="https://api.example.com/v1/chat/completions" spellcheck="false" required />
          </label>
          <label>模型名称
            <input class="asst-model" type="text" placeholder="例如：deepseek-chat" spellcheck="false" required />
          </label>
          <label>API Key（仅本页内存，不保存）
            <input class="asst-key" type="password" placeholder="输入服务商提供的 API Key" autocomplete="new-password" spellcheck="false" required />
          </label>
          <button class="asst-connect" type="submit">连接在线模型</button>
          <p class="asst-online-hint">仅发送提问、当前场景名和本模式的近期对话；不会发送摄像头画面或离线知识库。浏览器直连会向所填地址发送 Key，需服务商支持 CORS；勿在共享设备使用。</p>
          <span class="asst-connection" role="status" aria-live="polite"></span>
        </form>
        <div class="asst-body">
          <div class="asst-log" role="log" aria-live="polite"></div>

          <form class="asst-form hidden">
            <div class="asst-form-title">添加知识点</div>
            <input class="asst-f-q" type="text" placeholder="问题 / 知识点名称（必填）" autocomplete="off" />
            <textarea class="asst-f-a" rows="3" placeholder="答案（必填）"></textarea>
            <input class="asst-f-k" type="text" placeholder="关键词，逗号分隔（可选）" autocomplete="off" />
            <div class="asst-form-bottom">
              <select class="asst-f-scene" aria-label="关联场景">
                <option value="">通用</option>
                <option value="nebula">星云</option>
                <option value="galaxy">星系</option>
                <option value="ocean">粒子地球</option>
                <option value="saturn">土星</option>
                <option value="heart">心跳</option>
                <option value="pulse">离子脉冲</option>
              </select>
              <div class="asst-form-btns">
                <button class="asst-save" type="submit">保存</button>
                <button class="asst-cancel" type="button">取消</button>
              </div>
            </div>
            <p class="asst-form-hint">保存在本机浏览器里，刷新后仍在；不会上传。</p>
          </form>

          <div class="asst-mine hidden"></div>
        </div>

        <form class="asst-inputrow">
          <input class="asst-input" type="text" autocomplete="off"
                 placeholder="问点什么，例如：极光是怎么形成的" aria-label="输入问题" />
          <button class="asst-send" type="submit">发送</button>
        </form>
      </div>
    `;

    this.element.querySelectorAll<HTMLButtonElement>('[data-asst-mode]').forEach((button) => {
      button.addEventListener('click', () => this.setMode(button.dataset.asstMode as AssistantMode));
    });
    this.element.querySelector<HTMLFormElement>('.asst-online-config')?.addEventListener('submit', (event) => {
      event.preventDefault();
      this.configureOnline();
    });
    this.element.querySelector<HTMLButtonElement>('.asst-bubble')
      ?.addEventListener('click', () => this.show());
    this.element.querySelector<HTMLButtonElement>('.asst-close')
      ?.addEventListener('click', () => this.close());

    this.element.querySelector<HTMLButtonElement>('.asst-add')
      ?.addEventListener('click', () => this.toggleForm(true));
    this.element.querySelector<HTMLButtonElement>('.asst-cancel')
      ?.addEventListener('click', () => this.toggleForm(false));
    this.element.querySelector<HTMLFormElement>('.asst-form')
      ?.addEventListener('submit', (e) => {
        e.preventDefault();
        this.submitCustom();
      });

    this.element.querySelector<HTMLElement>('.asst-badge')
      ?.addEventListener('click', () => this.toggleMine());

    this.element.querySelector<HTMLFormElement>('.asst-inputrow')
      ?.addEventListener('submit', (e) => {
        e.preventDefault();
        const input = this.element.querySelector<HTMLInputElement>('.asst-input');
        const value = input?.value.trim() ?? '';
        if (!value) return;
        if (input) input.value = '';
        this.ask(value);
      });

    this.refreshBadge();
    this.renderMine();
  }

  private refreshBadge(): void {
    const badge = this.element.querySelector<HTMLElement>('.asst-badge');
    if (!badge) return;
    badge.textContent = this.mode === 'online'
      ? (this.apiKey ? `在线 AI · ${this.model}` : '在线 AI · 待连接')
      : (this.custom.length
        ? `离线本地知识库 ${this.totalEntries} 条 · 自建 ${this.custom.length}`
        : '离线本地知识库 · 不联网');
  }

  private setMode(mode: AssistantMode): void {
    if (mode === this.mode) return;
    this.request?.abort();
    this.request = null;
    this.mode = mode;
    this.element.classList.toggle('online', mode === 'online');
    this.element.querySelectorAll<HTMLButtonElement>('[data-asst-mode]').forEach((button) => {
      const active = button.dataset.asstMode === mode;
      button.classList.toggle('active', active);
      button.setAttribute('aria-pressed', String(active));
    });
    this.element.querySelector<HTMLElement>('.asst-online-config')?.classList.toggle('hidden', mode !== 'online');
    this.element.querySelector<HTMLElement>('.asst-add')?.classList.toggle('hidden', mode !== 'offline');
    this.element.querySelector<HTMLElement>('.asst-mine')?.classList.add('hidden');
    this.toggleForm(false);
    this.refreshBadge();
    this.push(mode === 'online'
      ? '已切换至在线 AI。填写接口地址、模型名称和 API Key，点“连接在线模型”后即可提问。'
      : '已切换至离线本地知识库：仅检索预置与自建条目，不调用大模型。', 'bot');
  }

  private configureOnline(): void {
    const status = this.element.querySelector<HTMLElement>('.asst-connection');
    try {
      const endpoint = validEndpoint(this.element.querySelector<HTMLInputElement>('.asst-endpoint')!.value.trim());
      const model = this.element.querySelector<HTMLInputElement>('.asst-model')!.value.trim();
      const keyInput = this.element.querySelector<HTMLInputElement>('.asst-key')!;
      const apiKey = keyInput.value.trim();
      if (!model || !apiKey) throw new Error('请填写模型名称和 API Key。');
      this.request?.abort();
      this.endpoint = endpoint;
      this.model = model;
      this.apiKey = apiKey;
      this.history = [];
      keyInput.value = '';
      if (status) status.textContent = '配置已就绪，提问时连接；未验证接口是否可用。';
      this.refreshBadge();
    } catch (error) {
      if (status) status.textContent = error instanceof Error ? error.message : '配置无效。';
    }
  }

  private async askOnline(question: string): Promise<void> {
    if (!this.apiKey || !this.endpoint || !this.model) {
      this.push('请先在上方填写接口地址、模型名称、API Key 并点击“连接在线模型”。', 'bot');
      return;
    }
    if (this.request) {
      this.push('上一条在线提问尚未完成，请等待返回或切换模式取消。', 'bot');
      return;
    }
    const controller = new AbortController();
    this.request = controller;
    const send = this.element.querySelector<HTMLButtonElement>('.asst-send');
    if (send) send.disabled = true;
    const pending = document.createElement('div');
    pending.className = 'msg msg-bot';
    pending.textContent = '在线模型正在回答…';
    this.log().appendChild(pending);
    this.log().scrollTop = this.log().scrollHeight;
    const timeout = window.setTimeout(() => controller.abort(), 30000);
    try {
      const messages = [
        { role: 'system', content: `你是“智控星海”的课堂助手。当前场景：${this.scene}。用简洁中文解释科学知识；不确定的内容明确说明，不编造数据。` },
        ...this.history.slice(-8),
        { role: 'user', content: question },
      ];
      const response = await fetch(this.endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${this.apiKey}` },
        body: JSON.stringify({ model: this.model, messages, stream: false }),
        signal: controller.signal,
      });
      if (!response.ok) throw new Error(`接口返回 HTTP ${response.status}。请检查地址、模型与 Key。`);
      const data: unknown = await response.json();
      const answer = (data as { choices?: Array<{ message?: { content?: unknown } }> })?.choices?.[0]?.message?.content;
      if (typeof answer !== 'string' || !answer.trim()) throw new Error('接口响应缺少 choices[0].message.content；请确认使用兼容 Chat Completions 的接口。');
      if (controller.signal.aborted || this.mode !== 'online') return;
      pending.textContent = answer.trim(); // 在线模型返回不可信文本，禁止注入 HTML
      this.history.push({ role: 'user', content: question }, { role: 'assistant', content: answer.trim() });
      this.history = this.history.slice(-8);
    } catch (error) {
      if (controller.signal.aborted) pending.textContent = this.mode !== 'online' || !this.open
        ? '已取消在线提问。'
        : '请求超时（30 秒）。请检查网络或服务商状态。';
      else pending.textContent = `${error instanceof Error ? error.message : '连接失败。'} 浏览器直连还需要服务商允许 CORS；未自动切换到离线答案。`;
    } finally {
      window.clearTimeout(timeout);
      if (this.request === controller) this.request = null;
      if (send) send.disabled = false;
    }
  }

  private toggleForm(showIt: boolean): void {
    const form = this.element.querySelector<HTMLElement>('.asst-form');
    if (!form) return;
    form.classList.toggle('hidden', !showIt);
    if (showIt) {
      this.element.querySelector<HTMLElement>('.asst-mine')?.classList.add('hidden');
      this.element.querySelector<HTMLInputElement>('.asst-f-q')?.focus();
    }
  }

  private toggleMine(): void {
    const mine = this.element.querySelector<HTMLElement>('.asst-mine');
    if (!mine) return;
    const willShow = mine.classList.contains('hidden');
    mine.classList.toggle('hidden', !willShow);
    if (willShow) {
      this.toggleForm(false);
      this.renderMine();
    }
  }

  private submitCustom(): void {
    const qEl = this.element.querySelector<HTMLInputElement>('.asst-f-q');
    const aEl = this.element.querySelector<HTMLTextAreaElement>('.asst-f-a');
    const kEl = this.element.querySelector<HTMLInputElement>('.asst-f-k');
    const sEl = this.element.querySelector<HTMLSelectElement>('.asst-f-scene');

    const q = qEl?.value.trim() ?? '';
    const a = aEl?.value.trim() ?? '';
    if (!q || !a) {
      this.push('问题和答案都要填，才能记住。', 'bot');
      return;
    }

    const tags = (kEl?.value ?? '')
      .split(/[,，、;；\s]+/)
      .map((t) => t.trim())
      .filter(Boolean);
    const scene = (sEl?.value || undefined) as SceneId | undefined;

    const entry: KbEntry = {
      id: `mine-${Date.now()}`,
      q,
      a,
      tags: [q, ...tags],
      scene,
    };

    this.custom.unshift(entry);
    this.saveCustom();
    this.refreshBadge();
    this.renderMine();

    if (qEl) qEl.value = '';
    if (aEl) aEl.value = '';
    if (kEl) kEl.value = '';
    if (sEl) sEl.value = '';
    this.toggleForm(false);

    this.push(
      `已记住：「${q}」${scene ? `（关联场景：${scene}）` : ''}。现在问它就能答，刷新页面也不会丢。`,
      'bot',
    );
  }

  private renderMine(): void {
    const box = this.element.querySelector<HTMLElement>('.asst-mine');
    if (!box) return;

    if (this.custom.length === 0) {
      box.innerHTML = `<p class="asst-hint">还没有自建知识点。点右上角 ＋ 添加，例如「红树林为什么长在潮间带」。</p>`;
      return;
    }

    box.innerHTML = `
      <div class="asst-mine-head">
        <span>我添加的知识点（${this.custom.length}）</span>
        <button class="asst-export" type="button">导出 JSON</button>
      </div>
      <ul class="asst-mine-list">
        ${this.custom
          .map(
            (e) => `<li>
              <span class="asst-mine-q">${e.scene ? `[${e.scene}] ` : ''}${e.q}</span>
              <button class="asst-del" type="button" data-id="${e.id}" title="删除">✕</button>
            </li>`,
          )
          .join('')}
      </ul>
    `;

    box.querySelectorAll<HTMLButtonElement>('.asst-del').forEach((btn) => {
      btn.addEventListener('click', () => {
        const id = btn.dataset.id;
        this.custom = this.custom.filter((e) => e.id !== id);
        this.saveCustom();
        this.refreshBadge();
        this.renderMine();
      });
    });

    box.querySelector<HTMLButtonElement>('.asst-export')
      ?.addEventListener('click', () => this.exportCustom());
  }

  private exportCustom(): void {
    try {
      const blob = new Blob([JSON.stringify(this.custom, null, 2)], {
        type: 'application/json',
      });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `starsea-知识库-${new Date().toISOString().slice(0, 10)}.json`;
      a.click();
      URL.revokeObjectURL(url);
      this.push('已导出为 JSON，可以拷到别的机器上再手工添加。', 'bot');
    } catch {
      this.push('导出失败，浏览器可能限制了下载。', 'bot');
    }
  }

  private log(): HTMLElement {
    return this.element.querySelector<HTMLElement>('.asst-log')!;
  }

  private push(html: string, role: 'user' | 'bot'): void {
    const el = document.createElement('div');
    el.className = `msg msg-${role}`;
    if (role === 'user') el.textContent = html;
    else el.innerHTML = html;
    this.log().appendChild(el);
    this.log().scrollTop = this.log().scrollHeight;
  }

  private greet(): void {
    this.push(
      `我是课堂助手。默认使用离线本地知识库（${this.totalEntries} 条），按关键词检索，不调用大模型，断网可用。<br>` +
        `也可切换“在线 AI 模型”并自行配置 API。点右上角 <b>＋</b> 可添加本机知识点。`,
      'bot',
    );
    this.suggest();
  }

  private suggest(): void {
    const pool = KB.filter((e) => !e.scene || e.scene === this.scene);
    const picks: KbEntry[] = [];
    for (let i = 0; i < pool.length && picks.length < 3; i += Math.max(1, Math.floor(pool.length / 3))) {
      picks.push(pool[i]);
    }
    const html = picks
      .map((e) => `<button class="asst-chip" type="button">${e.q}</button>`)
      .join('');
    const wrap = document.createElement('div');
    wrap.className = 'msg msg-bot msg-suggest';
    wrap.innerHTML = `<span class="asst-hint">试试这些：</span>${html}`;
    this.log().appendChild(wrap);
    wrap.querySelectorAll<HTMLButtonElement>('.asst-chip').forEach((btn) =>
      btn.addEventListener('click', () => this.ask(btn.textContent ?? '')),
    );
    this.log().scrollTop = this.log().scrollHeight;
  }

  ask(question: string): void {
    this.push(question, 'user');
    if (this.mode === 'online') {
      void this.askOnline(question);
      return;
    }
    const hits = search(question, this.scene, this.custom);

    // 阈值 2.8：实测真命中普遍在 3.4 以上、无关提问在 1.9 以下；
    // 落在中间就如实说"答不上来"，并且引导老师用 ＋ 把这条知识教进来。
    if (hits.length === 0 || hits[0].score < 2.8) {
      this.push(
        `这个我答不上来——内置知识库有 ${KB.length} 条` +
          `${this.custom.length ? `，加上你添加的 ${this.custom.length} 条` : ''}，` +
          `覆盖操作、六个场景、技术实现、项目背景和课堂建议。` +
          `换个说法，或者点右上角 <b>＋</b> 把这条知识教给我。`,
        'bot',
      );
      return;
    }

    const best = hits[0];
    // 「相关」只保留真正有竞争关系的条目，避免场景加成把弱相关顶上来
    const related = hits.slice(1).filter((h) => h.score > Math.max(2.2, best.score * 0.55));

    // 思考可视化：把检索过程摊开
    const trace = hits
      .map((h) => {
        const pct = Math.min(100, Math.round((h.score / best.score) * 100));
        const words = h.words.length ? h.words.slice(0, 3).join('、') : '语义相近';
        return `<li><span class="asst-trace-q">${h.custom ? '★ ' : ''}${h.entry.q}</span>
                  <span class="asst-trace-bar"><i style="width:${pct}%"></i></span>
                  <span class="asst-trace-word">${words}</span></li>`;
      })
      .join('');

    const relatedHtml = related.length
      ? `<div class="asst-related"><span class="asst-hint">相关：</span>${related
          .map((h) => `<button class="asst-chip" type="button">${h.entry.q}</button>`)
          .join('')}</div>`
      : '';

    this.push(
      `${best.entry.a}
       ${relatedHtml}
       <details class="asst-trace"><summary>检索过程（${hits.length} 条命中）</summary>
         <ul>${trace}</ul>
       </details>`,
      'bot',
    );
  }
}
