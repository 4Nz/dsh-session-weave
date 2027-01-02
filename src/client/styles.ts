export const WEAVE_STYLE_ID = "dsh-session-weave-styles";

const WEAVE_SCOPE_SELECTOR =
  ":where(.sw-backdrop, .sw-page-shell, .sw-settings, .sw-icon-btn, .sw-row-action-btn, .sw-row-tags-below, .sw-ws-running-pill, .sw-vopt-group, .sw-ctx-weave-section, .sw-composer-refs, .sw-tag-popover)";

const LIGHT_THEME_VARS = `
  --sw-canvas: #f5f5f7;
  --sw-panel: #ffffff;
  --sw-raised: #f4f4f6;
  --sw-hover: #eaecef;
  --sw-selected: #e2e5ea;
  --sw-seg-active-bg: #ffffff;
  --sw-seg-active-shadow: 0 1px 2px rgb(15 23 42 / 10%), 0 0 0 0.5px rgb(15 23 42 / 6%);
  --sw-line: rgb(15 23 42 / 9%);
  --sw-rim: rgb(15 23 42 / 16%);
  --sw-line-strong: rgb(15 23 42 / 26%);
  --sw-text: #18181b;
  --sw-body: #3f3f46;
  --sw-muted: #6b7280;
  --sw-action: #4f46e5;
  --sw-action-hover: #4338ca;
  --sw-focus: #4f46e5;
  --sw-current: #4f46e5;
  --sw-current-tint: rgb(79 70 229 / 7%);
  --sw-current-tint-strong: rgb(79 70 229 / 12%);
  --sw-current-border: rgb(79 70 229 / 22%);
  --sw-current-border-strong: rgb(79 70 229 / 36%);
  --sw-agent: #0f9d74;
  --sw-service: #0284c7;
  --sw-service-border: rgb(2 132 199 / 42%);
  --sw-feature: #7c3aed;
  --sw-concept: #c27803;
  --sw-success: #15803d;
  --sw-success-border: rgb(21 128 61 / 32%);
  --sw-warning: #b45309;
  --sw-warning-border: rgb(180 83 9 / 32%);
  --sw-danger: #dc2626;
  --sw-danger-hover: #b91c1c;
  --sw-danger-tint: rgb(220 38 38 / 10%);
  --sw-danger-border: rgb(220 38 38 / 32%);
  --sw-star: #ca8a04;
  --sw-star-border: rgb(202 138 4 / 42%);
  --sw-star-bg: rgb(202 138 4 / 10%);
  --sw-tint-subtle: rgb(15 23 42 / 2%);
  --sw-tint-fold: rgb(15 23 42 / 3.5%);
  --sw-row-tag-bg: rgb(15 23 42 / 5%);
  --sw-row-tag-border: rgb(15 23 42 / 10%);
  --sw-row-tag-text: #52525b;
  --sw-row-tag-hover-bg: rgb(15 23 42 / 10%);
  --sw-row-tag-hover-border: rgb(15 23 42 / 18%);
  --sw-ref-bg: rgb(15 23 42 / 3.5%);
  --sw-ref-hover-bg: rgb(15 23 42 / 6.5%);
  --sw-ref-head-bg: rgb(15 23 42 / 5%);
  --sw-ref-mode-bg: rgb(15 23 42 / 6%);
  --sw-ref-mode-hover-bg: rgb(15 23 42 / 12%);
  --sw-ref-x-bg: #ffffff;
  --sw-ref-x-hover-bg: #f4f4f6;
  --sw-ref-x-border: rgb(15 23 42 / 18%);
  --sw-ref-x-hover-border: rgb(15 23 42 / 30%);
  --sw-ref-x-shadow: 0 2px 6px rgb(15 23 42 / 16%);
  --sw-backdrop-bg: rgb(15 23 42 / 28%);
  --sw-swipe-bg: rgb(255 255 255 / 94%);
  --sw-swipe-shadow: 0 8px 22px rgb(15 23 42 / 14%);
  --sw-ctx-bg: #ffffff;
  --sw-ctx-shadow: 0 12px 32px rgb(15 23 42 / 14%), 0 1px 3px rgb(15 23 42 / 8%);
  --sw-popover-shadow: 0 14px 36px rgb(15 23 42 / 16%);
  --sw-toggle-bg: #d4d4d8;
  --sw-toggle-on-bg: #0f9d74;
  --sw-toggle-on-border: #0d8a66;
  --sw-toggle-knob: #ffffff;
  --sw-toggle-knob-shadow: 0 1px 2px rgb(15 23 42 / 24%);
  --sw-shadow: 0 18px 48px rgb(15 23 42 / 16%);
  --sw-lift: 0 3px 10px rgb(15 23 42 / 10%);
  --sw-svg-card-top: #ffffff;
  --sw-svg-card-bottom: #f8f9fb;
  --sw-svg-card-highlight: rgb(255 255 255 / 80%);
  --sw-svg-shadow-color: #0f172a;
  --sw-svg-shadow-opacity: 0.12;
  --sw-svg-edge: rgb(15 23 42 / 22%);
  --sw-svg-edge-conch: rgb(15 157 116 / 45%);
  --sw-svg-node-border: rgb(15 23 42 / 14%);
  --sw-svg-node-border-current: rgb(79 70 229 / 55%);
  --sw-svg-node-border-ext: rgb(15 157 116 / 45%);
  --sw-svg-check-bg: rgb(255 255 255 / 94%);
  --sw-svg-check-border: rgb(79 70 229 / 40%);
  --sw-svg-more-bg: rgb(15 23 42 / 7%);
  --sw-svg-more-text: #3f3f46;
  color-scheme: light;
`;

export const WEAVE_CSS = `
${WEAVE_SCOPE_SELECTOR} {
  --sw-canvas: #18181b;
  --sw-panel: #1e1e22;
  --sw-raised: #26262c;
  --sw-hover: #303037;
  --sw-selected: #393940;
  --sw-seg-active-bg: var(--sw-selected);
  --sw-seg-active-shadow: inset 0 1px rgb(255 255 255 / 9%), 0 1px 2px rgb(0 0 0 / 22%);
  --sw-line: rgb(255 255 255 / 9%);
  --sw-rim: rgb(255 255 255 / 16%);
  --sw-line-strong: rgb(255 255 255 / 24%);
  --sw-text: #f4f4f5;
  --sw-body: #c6c6ce;
  --sw-muted: #a1a1aa;
  --sw-action: #5757c9;
  --sw-action-hover: #6464d5;
  --sw-focus: #aaaaff;
  --sw-current: #b6baff;
  --sw-current-tint: rgb(182 186 255 / 7%);
  --sw-current-tint-strong: rgb(182 186 255 / 14%);
  --sw-current-border: rgb(182 186 255 / 16%);
  --sw-current-border-strong: rgb(182 186 255 / 34%);
  --sw-agent: #6bd6b0;
  --sw-service: #7bc9ef;
  --sw-service-border: rgb(123 201 239 / 45%);
  --sw-feature: #c4a7ed;
  --sw-concept: #e7bd80;
  --sw-success: #89d6a5;
  --sw-success-border: rgb(137 214 165 / 35%);
  --sw-warning: #f0c474;
  --sw-warning-border: rgb(240 196 116 / 35%);
  --sw-danger: #ff969c;
  --sw-danger-hover: #ffb3b7;
  --sw-danger-tint: rgb(255 150 156 / 12%);
  --sw-danger-border: rgb(255 150 156 / 38%);
  --sw-star: #e3b341;
  --sw-star-border: rgb(227 179 65 / 45%);
  --sw-star-bg: rgb(227 179 65 / 10%);
  --sw-tint-subtle: rgb(255 255 255 / 1.5%);
  --sw-tint-fold: rgb(255 255 255 / 3%);
  --sw-row-tag-bg: rgb(255 255 255 / 5.5%);
  --sw-row-tag-border: rgb(255 255 255 / 9%);
  --sw-row-tag-text: #a4a4ae;
  --sw-row-tag-hover-bg: rgb(255 255 255 / 13%);
  --sw-row-tag-hover-border: rgb(255 255 255 / 20%);
  --sw-ref-bg: rgb(255 255 255 / 4.5%);
  --sw-ref-hover-bg: rgb(255 255 255 / 7.5%);
  --sw-ref-head-bg: rgb(0 0 0 / 28%);
  --sw-ref-mode-bg: rgb(255 255 255 / 6%);
  --sw-ref-mode-hover-bg: rgb(255 255 255 / 14%);
  --sw-ref-x-bg: #1a1a1f;
  --sw-ref-x-hover-bg: #2e2e36;
  --sw-ref-x-border: rgb(255 255 255 / 22%);
  --sw-ref-x-hover-border: rgb(255 255 255 / 38%);
  --sw-ref-x-shadow: 0 2px 6px rgb(0 0 0 / 48%);
  --sw-backdrop-bg: rgb(0 0 0 / 54%);
  --sw-swipe-bg: rgb(30 30 34 / 92%);
  --sw-swipe-shadow: 0 8px 22px rgb(0 0 0 / 45%);
  --sw-ctx-bg: #232329;
  --sw-ctx-shadow: 0 14px 36px rgb(0 0 0 / 56%), inset 0 1px rgb(255 255 255 / 7%);
  --sw-popover-shadow: 0 14px 36px rgb(0 0 0 / 54%);
  --sw-toggle-bg: var(--sw-raised);
  --sw-toggle-on-bg: rgb(107 214 176 / 28%);
  --sw-toggle-on-border: rgb(107 214 176 / 65%);
  --sw-toggle-knob: var(--sw-text);
  --sw-toggle-knob-shadow: none;
  --sw-r-control: 6px;
  --sw-r-card: 10px;
  --sw-r-window: 14px;
  --sw-gap: 8px;
  --sw-shadow: 0 18px 56px rgb(0 0 0 / 48%);
  --sw-lift: 0 3px 10px rgb(0 0 0 / 24%);
  --sw-ease: 140ms cubic-bezier(.2, .7, .2, 1);
  --sw-svg-card-top: #303037;
  --sw-svg-card-bottom: #24242a;
  --sw-svg-card-highlight: rgb(255 255 255 / 9%);
  --sw-svg-shadow-color: #000000;
  --sw-svg-shadow-opacity: 0.32;
  --sw-svg-edge: rgb(255 255 255 / 22%);
  --sw-svg-edge-conch: rgb(107 214 176 / 45%);
  --sw-svg-node-border: rgb(255 255 255 / 14%);
  --sw-svg-node-border-current: rgb(182 186 255 / 60%);
  --sw-svg-node-border-ext: rgb(107 214 176 / 45%);
  --sw-svg-check-bg: rgb(24 24 27 / 88%);
  --sw-svg-check-border: rgb(182 186 255 / 45%);
  --sw-svg-more-bg: rgb(255 255 255 / 10%);
  --sw-svg-more-text: #e4e4e7;
  color-scheme: dark;
  font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", sans-serif;
}
:root[data-sw-theme="light"] ${WEAVE_SCOPE_SELECTOR} {
${LIGHT_THEME_VARS}
}
@media (prefers-color-scheme: light) {
  :root:not([data-sw-theme="dark"]) ${WEAVE_SCOPE_SELECTOR} {
${LIGHT_THEME_VARS}
  }
}
:where(.sw-backdrop, .sw-settings) :is(button, input, select) {
  font-family: inherit;
}
:is(.sw-modal, .sw-settings) :is(button, input, select, summary):focus-visible,
.sw-icon-btn:focus-visible {
  outline: 2px solid var(--sw-focus);
  outline-offset: 2px;
}
.sw-count {
  font-variant-numeric: tabular-nums;
  color: var(--sw-muted);
  font-size: 11.5px;
}
.sw-mono {
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
}

/* 左侧悬停卡片（宿主 HoverCard 在浅/深色主题下均为深色反色浮层，独立锁定高对比深底亮色变量） */
.sw-hover-box {
  --sw-text: #f4f4f5;
  --sw-body: #e4e4e7;
  --sw-muted: #b4b4be;
  --sw-line: rgb(255 255 255 / 14%);
  --sw-rim: rgb(255 255 255 / 24%);
  --sw-raised: rgb(255 255 255 / 9%);
  --sw-hover: rgb(255 255 255 / 16%);
  --sw-current: #7dd3fc;
  --sw-current-tint: rgb(125 211 252 / 11%);
  --sw-current-tint-strong: rgb(125 211 252 / 18%);
  --sw-current-border: rgb(125 211 252 / 34%);
  --sw-agent: #6ee7b7;
  --sw-service: #7dd3fc;
  --sw-feature: #d8b4fe;
  --sw-concept: #fcd34d;
  --sw-r-control: 6px;
  --sw-ease: 140ms cubic-bezier(.2, .7, .2, 1);
  color-scheme: dark;
  color: var(--sw-body);
  font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", sans-serif;
  margin-top: 8px;
  padding-top: 8px;
  border-top: 1px solid var(--sw-line);
  width: 100%;
  max-width: 100%;
  min-width: 0;
  box-sizing: border-box;
  display: flex;
  flex-direction: column;
  gap: 8px;
  overflow: hidden;
}
.sw-hover-summary {
  font-size: 12.5px;
  line-height: 1.55;
  color: var(--sw-body);
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
  word-break: break-word;
  overflow-wrap: anywhere;
}
.sw-hover-box .sw-hover-summary {
  display: block;
  -webkit-line-clamp: unset;
  font-size: 12px;
  line-height: 1.58;
  max-height: 220px;
  overflow-y: auto;
  white-space: pre-wrap;
}
.sw-hover-decision {
  display: flex;
  align-items: baseline;
  gap: 6px;
  max-width: 100%;
  box-sizing: border-box;
  padding: 5px 7px;
  border-radius: var(--sw-r-control);
  background: var(--sw-current-tint);
  border: 1px solid var(--sw-current-border);
  font-size: 11.5px;
  line-height: 1.5;
  color: var(--sw-text);
  word-break: break-word;
  overflow-wrap: anywhere;
}
.sw-hover-decision-k {
  flex: none;
  font-size: 10.5px;
  font-weight: 600;
  color: var(--sw-current);
}
.sw-tags {
  display: flex;
  flex-wrap: wrap;
  gap: 5px;
}
.sw-tag {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: 11.5px;
  line-height: 16px;
  padding: 2px 7px;
  border-radius: var(--sw-r-control);
  background: var(--sw-raised);
  border: 1px solid var(--sw-line);
  color: var(--sw-body);
  max-width: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  box-sizing: border-box;
}
.sw-tag-btn {
  cursor: pointer;
  transition: background var(--sw-ease), border-color var(--sw-ease), color var(--sw-ease);
}
.sw-tag-btn:hover {
  background: var(--sw-hover);
  border-color: var(--sw-rim);
  color: var(--sw-text);
}
.sw-link-chip {
  text-decoration: none;
  cursor: pointer;
  transition: background var(--sw-ease), border-color var(--sw-ease), color var(--sw-ease);
}
.sw-link-chip:hover {
  background: var(--sw-hover);
  border-color: var(--sw-service-border);
  color: var(--sw-text);
}
.sw-chip-k {
  flex: none;
  font-size: 10px;
  color: var(--sw-muted);
  opacity: 0.9;
}
.sw-chip-v {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.sw-inspector-decision {
  display: flex;
  align-items: baseline;
  gap: 6px;
  margin-top: 4px;
  padding: 6px 8px;
  border-radius: var(--sw-r-control);
  background: var(--sw-current-tint);
  border: 1px solid var(--sw-current-border);
  font-size: 12px;
  line-height: 1.5;
  color: var(--sw-text);
  word-break: break-word;
}
.sw-inspector-decision-k {
  flex: none;
  font-size: 10.5px;
  font-weight: 600;
  color: var(--sw-current);
}
.sw-lineage-item {
  display: flex;
  align-items: center;
  gap: 6px;
  width: 100%;
  padding: 5px 8px;
  border-radius: var(--sw-r-control);
  border: 1px solid var(--sw-line);
  background: var(--sw-raised);
  color: var(--sw-body);
  font-size: 12px;
  text-align: left;
  cursor: pointer;
  transition: background var(--sw-ease), border-color var(--sw-ease), color var(--sw-ease);
}
.sw-lineage-item:hover {
  background: var(--sw-hover);
  border-color: var(--sw-rim);
  color: var(--sw-text);
}
.sw-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  flex: none;
}

/* 左侧会话列表：在会话标题下方展示 1~3 个标签（固定 54px CSS Grid，hover 零像素抖动） */
.sw-row-anchor,
[data-row-key^="session:"] [data-slot-item]:has(> .sw-row-anchor) {
  display: none;
}
[data-row-key^="session:"]:has(> .sw-row-tags-below) {
  display: grid !important;
  grid-template-columns: 16px minmax(0, 1fr) auto;
  grid-template-rows: 20px 18px;
  align-items: center;
  row-gap: 4px;
  column-gap: 0;
  height: 54px !important;
  min-height: 54px !important;
  max-height: 54px !important;
  padding-top: 6px !important;
  padding-bottom: 6px !important;
  box-sizing: border-box;
}
[data-row-key^="session:"]:has(> .sw-row-tags-below) > :nth-child(1) {
  grid-column: 1;
  grid-row: 1;
}
[data-row-key^="session:"]:has(> .sw-row-tags-below) > :nth-child(2) {
  grid-column: 2;
  grid-row: 1;
}
[data-row-key^="session:"]:has(> .sw-row-tags-below) > :nth-child(3),
[data-row-key^="session:"]:has(> .sw-row-tags-below) > :nth-child(4) {
  grid-column: 3;
  grid-row: 1;
  justify-self: end;
}
.sw-row-tags-below {
  grid-column: 2 / -1;
  grid-row: 2;
  width: 100%;
  height: 18px;
  min-width: 0;
  display: flex;
  flex-wrap: nowrap;
  align-items: center;
  gap: 4px;
  padding-left: var(--dsh-sidebar-label-gap, 8px);
  box-sizing: border-box;
  overflow: hidden;
}
/* 匹配 DSH 原生 .JoiKIa_iconButton 尺寸（24×24 + -4px margin = 16px 布局盒），避免 hover 撑高行高 */
.sw-row-action-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 24px;
  height: 24px;
  margin: -4px;
  padding: 0;
  border: none;
  border-radius: var(--dsw-radius-xs, 4px);
  background: transparent;
  color: var(--dsw-alias-label-tertiary, var(--sw-muted));
  cursor: pointer;
  flex: none;
}
.sw-row-action-btn:hover {
  color: var(--dsw-alias-label-primary, var(--sw-text));
}
.sw-row-action-btn:focus-visible {
  outline: 2px solid var(--sw-focus);
  outline-offset: -2px;
}
.sw-row-tag {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 18px;
  max-width: 108px;
  padding: 0 6px;
  border-radius: 4px;
  border: 1px solid var(--sw-row-tag-border);
  background: var(--sw-row-tag-bg);
  color: var(--sw-row-tag-text);
  font-size: 10.5px;
  line-height: 16px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  cursor: pointer;
  flex: 0 1 auto;
  transition: background var(--sw-ease), color var(--sw-ease), border-color var(--sw-ease);
}
.sw-row-tag:hover {
  background: var(--sw-row-tag-hover-bg);
  border-color: var(--sw-row-tag-hover-border);
  color: var(--sw-text);
}
.sw-row-tag-text {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* 会话右键「管理标签」紧凑浮层 */
[data-row-key^="session:"].sw-row-tag-editing {
  outline: 1.5px solid rgb(170 170 255 / 62%);
  outline-offset: -1px;
  background-color: rgb(170 170 255 / 10%) !important;
}
:root[data-sw-theme="light"] [data-row-key^="session:"].sw-row-tag-editing {
  outline: 1.5px solid rgb(79 70 229 / 52%);
  background-color: rgb(79 70 229 / 8%) !important;
}
@media (prefers-color-scheme: light) {
  :root:not([data-sw-theme="dark"]) [data-row-key^="session:"].sw-row-tag-editing {
    outline: 1.5px solid rgb(79 70 229 / 52%);
    background-color: rgb(79 70 229 / 8%) !important;
  }
}
.sw-tag-popover-mask {
  position: fixed;
  inset: 0;
  z-index: 9995;
  background: transparent;
}
.sw-tag-popover {
  position: fixed;
  z-index: 9996;
  width: 312px;
  border-radius: 10px;
  background: var(--sw-panel);
  border: 1px solid var(--sw-rim);
  box-shadow: var(--sw-popover-shadow);
  padding: 10px 12px 12px;
  color: var(--sw-text);
  display: flex;
  flex-direction: column;
  gap: 8px;
  box-sizing: border-box;
  -webkit-app-region: no-drag;
}
.sw-tag-popover-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.sw-tag-popover-title {
  font-size: 12px;
  font-weight: 600;
  color: var(--sw-text);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.sw-tag-popover-sub {
  font-size: 11px;
  color: var(--sw-muted);
}
.sw-tag-popover-form {
  display: flex;
  gap: 6px;
}
.sw-tag-popover-input {
  flex: 1;
  min-width: 0;
  height: 28px;
  padding: 0 8px;
  border-radius: var(--sw-r-control);
  border: 1px solid var(--sw-rim);
  background: var(--sw-raised);
  color: var(--sw-text);
  font-size: 12px;
  outline: none;
}
.sw-tag-popover-input:focus {
  border-color: var(--sw-focus);
}
.sw-tag-popover-chip {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 22px;
  padding: 0 7px;
  border-radius: 5px;
  background: var(--sw-raised);
  border: 1px solid var(--sw-line);
  color: var(--sw-body);
  font-size: 11.5px;
}
.sw-tag-popover-chip-x {
  border: none;
  background: transparent;
  color: var(--sw-muted);
  cursor: pointer;
  padding: 0 1px;
  font-size: 12px;
  line-height: 1;
}
.sw-tag-popover-chip-x:hover {
  color: var(--sw-danger);
}
.sw-tag-popover-suggest {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 21px;
  padding: 0 7px;
  border-radius: 5px;
  border: 1px dashed var(--sw-rim);
  background: transparent;
  color: var(--sw-muted);
  font-size: 11px;
  cursor: pointer;
  transition: background var(--sw-ease), color var(--sw-ease), border-color var(--sw-ease);
}
.sw-tag-popover-suggest:hover {
  background: var(--sw-hover);
  border-color: var(--sw-rim);
  color: var(--sw-text);
}
.sw-tag-popover-suggest-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.sw-tag-popover-suggest-list {
  max-height: 132px;
  overflow-y: auto;
  padding-right: 2px;
}
.sw-tag-popover-toggle {
  border: none;
  background: transparent;
  color: var(--sw-focus);
  font-size: 11px;
  cursor: pointer;
  padding: 0 2px;
  line-height: 14px;
}
.sw-tag-popover-toggle:hover {
  text-decoration: underline;
}

/* 左侧工作区视图选项下拉菜单 & 会话右键菜单独立「Weave」分区 */
.sw-vopt-group {
  display: contents;
}
.sw-ctx-weave-section {
  display: flex;
  flex-direction: column;
  width: 100%;
}
.sw-ctx-weave-section .sw-vopt-item {
  padding: 6px 8px;
}
.sw-vopt-sep {
  background: var(--dsw-alias-border-l2, var(--sw-line));
  height: 0.5px;
  margin: 3px 8px;
}
.sw-vopt-label {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  color: var(--dsw-alias-label-tertiary, var(--sw-muted));
  padding: 3px 8px;
  font-size: 11px;
  line-height: 15px;
  user-select: none;
}
.sw-vopt-badge {
  font-size: 10px;
  line-height: 14px;
  padding: 0 4px;
  border-radius: 3px;
  color: var(--sw-current);
  background: var(--sw-current-tint-strong);
}
.sw-vopt-item {
  width: 100%;
  min-height: var(--dsh-menu-row-height, 30px);
  border-radius: var(--dsw-radius-md, 6px);
  cursor: pointer;
  color: var(--dsw-alias-label-primary, var(--sw-text));
  text-align: left;
  background: transparent;
  border: none;
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 4px 8px;
  font-size: 13px;
  line-height: 20px;
  font-family: inherit;
  box-sizing: border-box;
}
.sw-vopt-item:hover {
  background: var(--dsw-alias-interactive-bg-hover, var(--sw-hover));
}
.sw-vopt-icon {
  width: 14px;
  height: 14px;
  color: var(--dsw-alias-menu-icon, var(--sw-muted));
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
}
.sw-vopt-text {
  flex: 1;
  min-width: 0;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.sw-vopt-check {
  width: 14px;
  height: 14px;
  color: var(--dsw-alias-label-primary, var(--sw-text));
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
}
.sw-ai-badge {
  display: inline-flex;
  align-items: center;
  padding: 0 5px;
  height: 16px;
  line-height: 14px;
  border-radius: 4px;
  font-size: 10px;
  font-weight: 500;
  color: var(--sw-current);
  background: var(--sw-current-tint-strong);
  border: 1px solid var(--sw-current-border);
}

/* 宿主轻量入口按钮（对齐输入区左右原生 28×28 / 16px 纯图标按钮） */
.sw-icon-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 28px;
  height: 28px;
  padding: 0;
  border-radius: var(--dsw-radius-sm, 6px);
  border: none;
  background: transparent;
  color: var(--dsw-alias-label-secondary, var(--sw-body));
  cursor: pointer;
  flex: none;
  transition: background var(--sw-ease), color var(--sw-ease);
}
.sw-icon-btn:hover {
  background: var(--dsw-alias-interactive-bg-hover, var(--sw-hover));
  color: var(--dsw-alias-label-primary, var(--sw-text));
}

/* 输入框左上方已选会话引用卡片区（参考原生附件卡片：圆角卡片 + 右上角圆形 × + 底部细分割线） */
.sw-composer-refs {
  order: -1;
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 10px;
  padding: 6px 12px 11px;
  margin: 0 0 -2px;
  border-bottom: 1px solid var(--dsw-alias-border-l2, var(--sw-line));
  box-sizing: border-box;
}
.sw-ref-card {
  position: relative;
  width: 138px;
  height: 58px;
  border-radius: 10px;
  background: var(--sw-ref-bg);
  border: 1px solid var(--dsw-alias-border-l2, var(--sw-rim));
  box-sizing: border-box;
  flex: none;
  cursor: pointer;
  transition: border-color var(--sw-ease), background var(--sw-ease);
}
.sw-ref-card:hover {
  background: var(--sw-ref-hover-bg);
  border-color: var(--sw-line-strong);
}
.sw-ref-card-inner {
  width: 100%;
  height: 100%;
  border-radius: 9px;
  overflow: hidden;
  display: flex;
  flex-direction: column;
}
.sw-ref-card-head {
  height: 20px;
  padding: 0 16px 0 7px;
  background: var(--sw-ref-head-bg);
  border-bottom: 1px solid var(--sw-line);
  display: flex;
  align-items: center;
  gap: 4px;
  font-size: 10px;
  line-height: 1;
  color: var(--sw-muted);
  white-space: nowrap;
  overflow: hidden;
}
.sw-ref-card-head-text {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.sw-ref-card-mode {
  flex: none;
  height: 14px;
  padding: 0 4px;
  border-radius: 3px;
  border: 1px solid var(--sw-rim);
  background: var(--sw-ref-mode-bg);
  color: var(--sw-muted);
  font-size: 9px;
  line-height: 12px;
  cursor: pointer;
  transition: background var(--sw-ease), color var(--sw-ease), border-color var(--sw-ease);
}
.sw-ref-card-mode:hover {
  background: var(--sw-ref-mode-hover-bg);
  color: var(--sw-text);
}
.sw-ref-card-mode-full {
  color: var(--sw-current);
  background: var(--sw-current-tint-strong);
  border-color: var(--sw-current-border-strong);
}
.sw-ref-card-body {
  flex: 1;
  padding: 4px 7px;
  font-size: 11px;
  line-height: 1.32;
  color: var(--sw-text);
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
  word-break: break-word;
}
.sw-ref-card-x {
  position: absolute;
  top: -7px;
  right: -7px;
  z-index: 2;
  width: 20px;
  height: 20px;
  border-radius: 50%;
  border: 1px solid var(--sw-ref-x-border);
  background: var(--sw-ref-x-bg);
  color: var(--sw-text);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  padding: 0;
  cursor: pointer;
  box-shadow: var(--sw-ref-x-shadow);
  transition: background var(--sw-ease), border-color var(--sw-ease), transform var(--sw-ease);
}
.sw-ref-card-x:hover {
  background: var(--sw-ref-x-hover-bg);
  border-color: var(--sw-ref-x-hover-border);
  transform: scale(1.06);
}

/* 独立浮窗 */
.sw-backdrop {
  position: fixed;
  inset: 0;
  z-index: 9990;
  background: var(--sw-backdrop-bg);
  backdrop-filter: blur(4px);
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 18px;
  -webkit-app-region: no-drag;
}
.sw-modal {
  position: relative;
  width: min(860px, calc(100vw - 36px));
  height: min(680px, calc(100vh - 44px));
  display: flex;
  flex-direction: column;
  border-radius: var(--sw-r-window);
  overflow: hidden;
  background: var(--sw-panel);
  border: 1px solid var(--sw-rim);
  color: var(--sw-text);
  box-shadow: var(--sw-shadow);
}
.sw-modal.sw-graph-mode {
  width: min(1080px, calc(100vw - 36px));
  height: min(740px, calc(100vh - 44px));
}
/* 独立主面板模式（sidebar.panellist -> main 全屏铺满） */
.sw-page-shell {
  flex: 1;
  min-width: 0;
  min-height: 0;
  width: 100%;
  height: 100%;
  display: flex;
  flex-direction: column;
  background: var(--sw-panel);
  color: var(--sw-text);
}
.sw-modal.sw-modal-embedded {
  width: 100%;
  height: 100%;
  max-width: none;
  max-height: none;
  flex: 1;
  min-height: 0;
  border-radius: 0;
  border: none;
  box-shadow: none;
}

/* 顶栏（52px） */
.sw-modal-head {
  display: flex;
  align-items: center;
  gap: 12px;
  min-height: 52px;
  padding: 10px 16px;
  border-bottom: 1px solid var(--sw-line);
}
.sw-search-wrap {
  flex: 1;
  min-width: 0;
  position: relative;
  display: flex;
  align-items: center;
}
.sw-search-input {
  width: 100%;
  height: 32px;
  background: var(--sw-raised);
  border: 1px solid var(--sw-line);
  border-radius: var(--sw-r-control);
  padding: 0 78px 0 11px;
  color: var(--sw-text);
  font-size: 13px;
  outline: none;
  transition: border-color var(--sw-ease);
}
.sw-search-input::placeholder {
  color: var(--sw-muted);
}
.sw-search-input:focus {
  border-color: var(--sw-rim);
}
.sw-search-suffix {
  position: absolute;
  right: 8px;
  display: inline-flex;
  align-items: center;
  gap: 6px;
}
.sw-search-clear {
  width: 18px;
  height: 18px;
  border-radius: 50%;
  border: 0;
  background: var(--sw-hover);
  color: var(--sw-body);
  font-size: 12px;
  line-height: 1;
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  justify-content: center;
}
.sw-search-clear:hover {
  background: var(--sw-selected);
  color: var(--sw-text);
}

/* 中性分段控件（彻底去除多余亮紫） */
.sw-seg {
  display: inline-flex;
  align-items: center;
  height: 30px;
  padding: 2px;
  border-radius: var(--sw-r-control);
  background: var(--sw-raised);
  border: 1px solid var(--sw-line);
  flex-shrink: 0;
}
.sw-seg button {
  height: 24px;
  padding: 0 10px;
  border-radius: 4px;
  border: 0;
  background: transparent;
  color: var(--sw-muted);
  font-size: 12px;
  cursor: pointer;
  transition: background var(--sw-ease), color var(--sw-ease);
}
.sw-seg button:hover:not(:disabled) {
  color: var(--sw-text);
}
.sw-seg button:disabled {
  opacity: 0.36;
  cursor: not-allowed;
}
.sw-seg button:is([aria-selected="true"], [aria-pressed="true"]) {
  background: var(--sw-seg-active-bg);
  color: var(--sw-text);
  font-weight: 500;
  box-shadow: var(--sw-seg-active-shadow);
}
.sw-seg-sm {
  height: 26px;
  padding: 2px;
}
.sw-seg-sm button {
  height: 20px;
  padding: 0 9px;
  font-size: 11.5px;
}

/* 三层独立筛选栈 */
.sw-filter-stack {
  display: grid;
  gap: 6px;
  padding: 8px 16px;
  border-bottom: 1px solid var(--sw-line);
  background: var(--sw-tint-subtle);
}
.sw-filter-level {
  display: grid;
  grid-template-columns: 64px minmax(0, 1fr) auto;
  gap: 8px;
  align-items: center;
  min-height: 26px;
}
.sw-filter-divider {
  height: 1px;
  background: var(--sw-line);
  margin: 1px 0;
}
.sw-filter-lbl {
  font-size: 11.5px;
  color: var(--sw-muted);
  font-weight: 500;
  white-space: nowrap;
}
.sw-filter-items {
  display: flex;
  min-width: 0;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}
.sw-select {
  height: 26px;
  max-width: 196px;
  background: var(--sw-raised);
  color: var(--sw-text);
  border: 1px solid var(--sw-line);
  border-radius: var(--sw-r-control);
  padding: 0 8px;
  font-size: 12px;
  outline: none;
  cursor: pointer;
}
.sw-select option {
  background: var(--sw-panel);
  color: var(--sw-text);
}

/* L1 Agent 平面选项 / L2 分类文字下划线 / L3 热门实体小标签 */
.sw-agent-option,
.sw-kind-option,
.sw-entity-option {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  flex: none;
  min-height: 24px;
  padding: 0 8px;
  background: transparent;
  border: 0;
  color: var(--sw-body);
  font-size: 12px;
  cursor: pointer;
  transition: background var(--sw-ease), color var(--sw-ease), border-color var(--sw-ease);
}
.sw-agent-option,
.sw-entity-option {
  border-radius: var(--sw-r-control);
}
.sw-entity-option {
  max-width: 176px;
  border: 1px solid var(--sw-line);
}
.sw-entity-custom {
  border-color: var(--sw-current-border-strong);
  background: var(--sw-current-tint);
}
.sw-entity-custom .sw-entity-hash {
  color: var(--sw-current);
  opacity: 0.95;
}
.sw-entity-name {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.sw-entity-hash {
  color: var(--sw-muted);
  opacity: 0.7;
}
:is(.sw-agent-option, .sw-kind-option, .sw-entity-option):hover:not(:disabled) {
  background: var(--sw-hover);
  color: var(--sw-text);
}
:is(.sw-agent-option, .sw-entity-option)[aria-pressed="true"] {
  background: var(--sw-selected);
  color: var(--sw-text);
  border-color: var(--sw-rim);
  font-weight: 500;
}
.sw-kind-option {
  border-radius: 4px 4px 0 0;
  color: var(--sw-muted);
}
.sw-kind-option[aria-pressed="true"] {
  color: var(--sw-text);
  font-weight: 600;
  box-shadow: inset 0 -2px var(--sw-body);
}
.sw-link-btn {
  border: 0;
  background: transparent;
  color: var(--sw-muted);
  font-size: 11.5px;
  padding: 2px 6px;
  border-radius: 4px;
  cursor: pointer;
  white-space: nowrap;
  flex-shrink: 0;
}
.sw-link-btn:hover:not(:disabled) {
  background: var(--sw-hover);
  color: var(--sw-text);
}
.sw-link-btn:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

/* 主体区 */
.sw-body {
  flex: 1;
  min-height: 0;
  overflow: hidden;
  display: flex;
  flex-direction: column;
}
.sw-list-scroll {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
}
.sw-graph-split {
  display: grid;
  grid-template-columns: minmax(0, 1fr) clamp(280px, 29%, 312px);
  flex: 1;
  min-height: 0;
}
/* 画布纵向弹性排布：状态条 / SVG 绘图区 / 可选单行溢出提示 / 图例，杜绝压盖节点 */
.sw-graph-stage {
  display: flex;
  flex-direction: column;
  min-height: 0;
  background: var(--sw-canvas);
  overflow: hidden;
}
.sw-stage-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  height: 38px;
  flex: none;
  padding: 0 12px;
  border-bottom: 1px solid var(--sw-line);
  font-size: 11.5px;
  color: var(--sw-muted);
  background: var(--sw-tint-subtle);
}
.sw-stage-left {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
  flex: 1;
}
/* 图谱历史前进 / 后退按钮（与 Mac 触控板双指滑联动） */
.sw-nav-group {
  display: inline-flex;
  align-items: center;
  height: 26px;
  padding: 2px;
  gap: 1px;
  border-radius: var(--sw-r-control);
  background: var(--sw-raised);
  border: 1px solid var(--sw-line);
  flex-shrink: 0;
}
.sw-nav-btn {
  width: 22px;
  height: 20px;
  border: 0;
  border-radius: 4px;
  background: transparent;
  color: var(--sw-body);
  font-size: 14px;
  line-height: 1;
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  transition: background var(--sw-ease), color var(--sw-ease);
}
.sw-nav-btn:hover:not(:disabled) {
  background: var(--sw-hover);
  color: var(--sw-text);
}
.sw-nav-btn:disabled {
  opacity: 0.28;
  cursor: default;
}
.sw-stage-title {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.sw-stage-canvas {
  position: relative;
  flex: 1;
  min-height: 0;
  overflow: hidden;
  overscroll-behavior-x: contain;
}
/* Mac 触控板双指横向滑边缘指示胶囊 */
.sw-swipe-hint {
  position: absolute;
  top: 50%;
  z-index: 6;
  pointer-events: none;
  padding: 5px 11px;
  border-radius: 999px;
  background: var(--sw-swipe-bg);
  border: 1px solid var(--sw-rim);
  color: var(--sw-text);
  font-size: 11.5px;
  font-weight: 500;
  box-shadow: var(--sw-swipe-shadow);
  backdrop-filter: blur(8px);
  transition: opacity 70ms linear;
}
.sw-swipe-left {
  left: 14px;
}
.sw-swipe-right {
  right: 14px;
}
/* 节点右上角勾选按钮弹性显现 + 悬停预览勾号 */
@keyframes swCheckPop {
  from {
    opacity: 0;
    transform: scale(0.7);
  }
  to {
    opacity: 1;
    transform: scale(1);
  }
}
.sw-node-check-inner {
  transform-box: fill-box;
  transform-origin: center;
  animation: swCheckPop 150ms cubic-bezier(.22, 1.18, .36, 1);
  transition: transform var(--sw-ease);
}
.sw-node-check-btn:hover .sw-node-check-inner {
  transform: scale(1.08);
}
.sw-node-check-btn .sw-node-check-ghost {
  opacity: 0.22;
  transition: opacity var(--sw-ease);
}
.sw-node-check-btn:hover .sw-node-check-ghost {
  opacity: 0.92;
}
.sw-node-check-btn:hover .sw-node-check-box {
  stroke: var(--sw-current);
}
.sw-graph-svg {
  width: 100%;
  height: 100%;
  display: block;
}
.sw-stage-overflow {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 2px;
  height: 24px;
  flex: none;
  padding: 0 12px;
  border-top: 1px solid var(--sw-line);
  background: var(--sw-tint-subtle);
  font-size: 11px;
  color: var(--sw-muted);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.sw-stage-overflow-link {
  border: none;
  background: transparent;
  color: var(--sw-focus);
  font-size: 11px;
  padding: 0 2px;
  cursor: pointer;
}
.sw-stage-overflow-link:hover {
  text-decoration: underline;
}
.sw-stage-legend {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  height: 28px;
  flex: none;
  padding: 0 14px;
  border-top: 1px solid var(--sw-line);
  font-size: 11px;
  color: var(--sw-muted);
  background: var(--sw-tint-subtle);
}
.sw-legend-items {
  display: flex;
  align-items: center;
  gap: 12px;
  overflow: hidden;
}
.sw-legend-item {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  white-space: nowrap;
}

/* 右侧 Inspector（固定头 / 滚动正文 / 固定操作） */
.sw-inspector {
  border-left: 1px solid var(--sw-line);
  display: grid;
  grid-template-rows: auto minmax(0, 1fr) auto;
  min-width: 0;
  min-height: 0;
  overflow: hidden;
  background: var(--sw-panel);
}
.sw-inspector-head {
  padding: 14px 16px 12px;
  border-bottom: 1px solid var(--sw-line);
  display: flex;
  flex-direction: column;
  gap: 6px;
  min-width: 0;
}
.sw-inspector-meta {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  min-width: 0;
  font-size: 11.5px;
  color: var(--sw-muted);
}
.sw-inspector-title {
  font-size: 15px;
  font-weight: 600;
  line-height: 21px;
  color: var(--sw-text);
  word-break: break-word;
}
.sw-inspector-body {
  padding: 14px 16px;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 14px;
}
.sw-inspector-sec {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.sw-inspector-label {
  font-size: 11.5px;
  color: var(--sw-muted);
  font-weight: 500;
}
.sw-reason-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 6px 9px;
  border-radius: var(--sw-r-control);
  background: var(--sw-raised);
  border: 1px solid var(--sw-line);
  color: var(--sw-body);
  font-size: 12px;
}
.sw-inspector-actions {
  padding: 12px 16px;
  border-top: 1px solid var(--sw-line);
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}

/* 列表行 */
.sw-row {
  display: flex;
  align-items: flex-start;
  gap: 10px;
  padding: 11px 16px;
  border-bottom: 1px solid var(--sw-line);
  cursor: pointer;
  transition: background var(--sw-ease);
}
.sw-row:hover {
  background: var(--sw-raised);
}

/* 底栏 */
.sw-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 10px 16px;
  border-top: 1px solid var(--sw-line);
  font-size: 12px;
  color: var(--sw-muted);
  background: var(--sw-panel);
}

/* 按钮体系：唯一实色主按钮 --sw-action，其余均克制中性 */
.sw-btn-primary {
  height: 30px;
  padding: 0 14px;
  border-radius: var(--sw-r-control);
  border: 1px solid var(--sw-rim);
  background: var(--sw-action);
  color: #ffffff;
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
  white-space: nowrap;
  transition: background var(--sw-ease);
}
.sw-btn-primary:hover:not(:disabled) {
  background: var(--sw-action-hover);
}
.sw-btn-primary:disabled {
  background: var(--sw-raised);
  color: var(--sw-muted);
  border-color: var(--sw-line);
  opacity: 1;
  cursor: not-allowed;
}
.sw-btn-cancel {
  height: 30px;
  padding: 0 12px;
  border-radius: var(--sw-r-control);
  border: 1px solid var(--sw-rim);
  background: var(--sw-raised);
  color: var(--sw-text);
  font-size: 12px;
  cursor: pointer;
  white-space: nowrap;
  transition: background var(--sw-ease);
}
.sw-btn-cancel:hover:not(:disabled) {
  background: var(--sw-hover);
}
.sw-btn-cancel:disabled {
  color: var(--sw-muted);
  border-color: var(--sw-line);
  cursor: not-allowed;
}
.sw-btn-sm {
  height: 26px;
  padding: 0 9px;
  border-radius: var(--sw-r-control);
  border: 1px solid var(--sw-rim);
  background: var(--sw-raised);
  color: var(--sw-body);
  font-size: 11.5px;
  cursor: pointer;
  white-space: nowrap;
  transition: background var(--sw-ease), color var(--sw-ease);
}
.sw-btn-sm:hover:not(:disabled) {
  background: var(--sw-hover);
  color: var(--sw-text);
}
.sw-btn-sm:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}
.sw-btn-open {
  background: transparent;
  border-color: var(--sw-line);
  color: var(--sw-muted);
}
.sw-btn-open:hover:not(:disabled) {
  background: var(--sw-hover);
  border-color: var(--sw-rim);
  color: var(--sw-text);
}

/* 设置页：低噪声原生表单 */
.sw-settings {
  padding: 20px 24px;
  display: flex;
  flex-direction: column;
  gap: 16px;
  max-width: 720px;
  background: transparent;
  color: var(--sw-text);
  font-size: 13px;
}
.sw-kbd {
  display: inline-flex;
  align-items: center;
  padding: 1px 6px;
  border-radius: 5px;
  background: var(--sw-raised);
  border: 1px solid var(--sw-rim);
  color: var(--sw-body);
  font-size: 11.5px;
  font-weight: 500;
}
.sw-card {
  padding: 16px;
  border-radius: var(--sw-r-card);
  background: var(--sw-panel);
  border: 1px solid var(--sw-line);
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.sw-setting-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  min-height: 44px;
}
.sw-stats-row {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 12px;
}
.sw-stat-val {
  font-size: 18px;
  line-height: 24px;
  font-weight: 600;
  color: var(--sw-text);
  font-variant-numeric: tabular-nums;
}
.sw-stat-lbl {
  font-size: 12px;
  line-height: 18px;
  color: var(--sw-muted);
}
.sw-toggle {
  position: relative;
  box-sizing: border-box;
  display: inline-flex;
  align-items: center;
  width: 38px;
  height: 22px;
  border-radius: 999px;
  border: 1px solid var(--sw-rim);
  background: var(--sw-toggle-bg);
  cursor: pointer;
  padding: 2px;
  flex-shrink: 0;
  transition: background var(--sw-ease), border-color var(--sw-ease);
}
.sw-toggle[aria-checked="true"] {
  background: var(--sw-toggle-on-bg);
  border-color: var(--sw-toggle-on-border);
}
.sw-toggle:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}
.sw-toggle-knob {
  width: 16px;
  height: 16px;
  border-radius: 50%;
  background: var(--sw-toggle-knob);
  box-shadow: var(--sw-toggle-knob-shadow);
  transform: translateX(0);
  transition: transform var(--sw-ease);
}
.sw-toggle[aria-checked="true"] .sw-toggle-knob {
  transform: translateX(16px);
}
.sw-details {
  border-radius: var(--sw-r-card);
  background: var(--sw-panel);
  border: 1px solid var(--sw-line);
  padding: 12px 16px;
}
.sw-details summary {
  cursor: pointer;
  font-weight: 500;
  color: var(--sw-body);
  list-style: none;
  display: flex;
  align-items: center;
  justify-content: space-between;
}
.sw-details summary::-webkit-details-marker {
  display: none;
}
.sw-details[open] .sw-caret {
  transform: rotate(180deg);
}
.sw-caret {
  display: inline-block;
  transition: transform var(--sw-ease);
}
.sw-kw-chip {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 3px 8px;
  border-radius: var(--sw-r-control);
  background: var(--sw-raised);
  border: 1px solid var(--sw-rim);
  color: var(--sw-text);
  font-size: 12px;
}
.sw-kw-del {
  border: 0;
  background: transparent;
  color: var(--sw-muted);
  cursor: pointer;
  padding: 0 2px;
  font-size: 13px;
  line-height: 1;
}
.sw-kw-del:hover {
  color: var(--sw-text);
}
.sw-notice {
  padding: 8px 12px;
  border-radius: var(--sw-r-control);
  font-size: 12px;
  border: 1px solid var(--sw-line);
  background: var(--sw-raised);
  color: var(--sw-body);
}
.sw-notice[data-tone="success"] {
  border-color: var(--sw-success-border);
  color: var(--sw-success);
}
.sw-notice[data-tone="warning"] {
  border-color: var(--sw-warning-border);
  color: var(--sw-warning);
}
.sw-notice[data-tone="danger"] {
  border-color: var(--sw-danger-border);
  color: var(--sw-danger);
}

/* 节点右键上下文菜单 */
.sw-ctx-menu {
  position: absolute;
  z-index: 60;
  min-width: 212px;
  max-width: 264px;
  padding: 5px;
  border-radius: 9px;
  background: var(--sw-ctx-bg);
  border: 1px solid var(--sw-rim);
  box-shadow: var(--sw-ctx-shadow);
  display: flex;
  flex-direction: column;
  gap: 2px;
  animation: sw-ctx-in 90ms ease-out;
}
@keyframes sw-ctx-in {
  from { opacity: 0; transform: scale(0.97) translateY(-2px); }
  to { opacity: 1; transform: scale(1) translateY(0); }
}
.sw-ctx-head {
  padding: 5px 8px 6px;
  border-bottom: 1px solid var(--sw-line);
  margin-bottom: 3px;
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.sw-ctx-role {
  font-size: 10.5px;
  color: var(--sw-muted);
  display: inline-flex;
  align-items: center;
  gap: 5px;
}
.sw-ctx-title {
  font-size: 12px;
  font-weight: 600;
  color: var(--sw-text);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.sw-ctx-item {
  width: 100%;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 6px 8px;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: var(--sw-text);
  font-size: 12.5px;
  text-align: left;
  cursor: pointer;
  transition: background var(--sw-ease), color var(--sw-ease);
}
.sw-ctx-item:hover:not(:disabled) {
  background: var(--sw-hover);
}
.sw-ctx-item:disabled {
  opacity: 0.4;
  cursor: not-allowed;
}
.sw-ctx-item-danger {
  color: var(--sw-danger);
}
.sw-ctx-item-danger:hover:not(:disabled) {
  background: var(--sw-danger-tint);
  color: var(--sw-danger-hover);
}
.sw-ctx-hint {
  font-size: 11px;
  color: var(--sw-muted);
  flex-shrink: 0;
}
.sw-ctx-sep {
  height: 1px;
  background: var(--sw-line);
  margin: 3px 4px;
}
.sw-footer-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-shrink: 0;
}
.sw-footer-link {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 5px 10px;
  border-radius: var(--sw-r-control);
  border: 1px solid var(--sw-line);
  background: transparent;
  color: var(--sw-body);
  font-size: 12px;
  line-height: 1.2;
  text-decoration: none;
  white-space: nowrap;
  cursor: pointer;
  transition: background var(--sw-ease), border-color var(--sw-ease), color var(--sw-ease);
}
.sw-footer-link:hover {
  background: var(--sw-hover);
  border-color: var(--sw-line-strong);
  color: var(--sw-text);
}
.sw-footer-star svg {
  color: var(--sw-star);
}
.sw-footer-star:hover {
  border-color: var(--sw-star-border);
  background: var(--sw-star-bg);
}
/* 会话清理与原生设置页布局（单层 Tab + 左文案右控件 Row + 轻折叠区，零嵌套双边框） */
.sw-set-header {
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.sw-set-title {
  margin: 0;
  font-size: 17px;
  line-height: 24px;
  font-weight: 600;
  color: var(--sw-text);
}
.sw-set-status {
  font-size: 12px;
  line-height: 18px;
  color: var(--sw-muted);
}
.sw-set-tabs {
  display: flex;
  align-items: center;
  gap: 18px;
  border-bottom: 1px solid var(--sw-line);
}
.sw-set-tab {
  position: relative;
  border: 0;
  background: transparent;
  color: var(--sw-muted);
  font-size: 13px;
  font-weight: 500;
  padding: 8px 2px 10px;
  cursor: pointer;
  transition: color var(--sw-ease);
}
.sw-set-tab:hover {
  color: var(--sw-text);
}
.sw-set-tab.is-active {
  color: var(--sw-text);
}
.sw-set-tab.is-active::after {
  content: "";
  position: absolute;
  left: 0;
  right: 0;
  bottom: -1px;
  height: 2px;
  border-radius: 2px;
  background: var(--sw-action);
}
.sw-set-pane,
.sw-cln-root {
  display: flex;
  flex-direction: column;
  gap: 20px;
}
.sw-set-group {
  display: flex;
  flex-direction: column;
}
.sw-set-group-title {
  font-size: 12px;
  font-weight: 600;
  color: var(--sw-muted);
  margin-bottom: 4px;
}
.sw-set-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  min-height: 48px;
  padding: 8px 0;
  border-bottom: 1px solid var(--sw-line);
}
.sw-set-row:last-child {
  border-bottom: 0;
}
.sw-set-row-compact {
  min-height: 44px;
  padding: 6px 0;
}
.sw-set-row-compact .sw-set-row-ctrl {
  gap: 6px;
}
.sw-set-row-main {
  min-width: 0;
  flex: 1;
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.sw-set-row-title {
  font-size: 13px;
  line-height: 18px;
  font-weight: 500;
  color: var(--sw-text);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.sw-set-row-sub {
  font-size: 12px;
  line-height: 17px;
  color: var(--sw-muted);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.sw-set-row-ctrl {
  flex-shrink: 0;
  display: flex;
  align-items: center;
  gap: 8px;
}
.sw-set-subcontrols {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 12px;
  padding: 8px 0 10px;
  border-bottom: 1px solid var(--sw-line);
}
.sw-set-inline-ctl {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  color: var(--sw-muted);
}
.sw-set-fold {
  border-radius: var(--sw-r-card);
  background: var(--sw-tint-fold);
  padding: 0 14px;
}
.sw-set-fold-head {
  min-height: 46px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  cursor: pointer;
  list-style: none;
  font-size: 13px;
  font-weight: 500;
  color: var(--sw-text);
}
.sw-set-fold-head::-webkit-details-marker {
  display: none;
}
.sw-set-fold[open] .sw-caret {
  transform: rotate(180deg);
}
.sw-set-fold-meta {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  font-size: 12px;
  font-weight: 400;
  color: var(--sw-muted);
  flex-shrink: 0;
}
.sw-set-fold-body {
  padding: 4px 0 14px;
  border-top: 1px solid var(--sw-line);
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.sw-set-block {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding-top: 6px;
}
.sw-set-flat-list {
  display: flex;
  flex-direction: column;
}
.sw-set-maint-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  padding-top: 6px;
}
.sw-set-footer {
  display: flex;
  align-items: center;
  gap: 10px;
  padding-top: 12px;
  border-top: 1px solid var(--sw-line);
}
.sw-cln-head-title {
  font-size: 14px;
  font-weight: 600;
}
.sw-cln-auto-lbl {
  font-size: 12px;
  color: var(--sw-muted);
}
.sw-cln-action-block {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 12px 0 4px;
}
.sw-cln-action-btns {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.sw-cln-status-line {
  font-size: 12px;
  line-height: 17px;
  color: var(--sw-muted);
}
.sw-cln-progress-track {
  height: 3px;
  border-radius: 999px;
  background: var(--sw-raised);
  overflow: hidden;
}
.sw-cln-progress-fill {
  height: 100%;
  border-radius: 999px;
  background: var(--sw-action);
  transition: width 220ms ease;
}
.sw-cln-inline-sub {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  white-space: nowrap;
}
.sw-cln-num-input {
  width: 54px;
  padding: 2px 6px;
  border-radius: var(--sw-r-control);
  border: 1px solid var(--sw-rim);
  background: var(--sw-raised);
  color: var(--sw-text);
  font-size: 12px;
  font-variant-numeric: tabular-nums;
}
.sw-cln-batches-wrap {
  display: flex;
  flex-direction: column;
  gap: 14px;
}
.sw-cln-batch-flat {
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.sw-cln-batch-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding-bottom: 4px;
}
.sw-cln-link-btn {
  align-self: flex-start;
  border: 0;
  background: transparent;
  padding: 2px 0;
  color: var(--sw-current);
  font-size: 12px;
  cursor: pointer;
}
.sw-cln-link-btn:hover {
  text-decoration: underline;
}
.sw-cln-status-restored {
  font-size: 11.5px;
  color: var(--sw-success);
  white-space: nowrap;
}
.sw-cln-status-failed {
  font-size: 11.5px;
  color: var(--sw-warning);
  white-space: nowrap;
}
@media (max-width: 520px) {
  .sw-set-row-sub {
    white-space: normal;
  }
  .sw-set-row-compact {
    flex-wrap: wrap;
    row-gap: 6px;
  }
  .sw-set-row-compact .sw-set-row-ctrl {
    margin-left: auto;
  }
}
@keyframes sw-ws-spin {
  to {
    transform: rotate(360deg);
  }
}

/* 工作区行尾运行中胶囊（方案 A：旋转微圆环 + 运行数量，Hover / 菜单展开时自动让位给原生操作按钮） */
.sw-ws-running-pill {
  flex: none;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 19px;
  padding: 0 6px;
  margin-left: 4px;
  border-radius: 999px;
  background: var(--sw-current-tint-strong);
  border: 1px solid var(--sw-current-border);
  color: var(--sw-current);
  font-size: 11px;
  font-weight: 600;
  line-height: 1;
  font-variant-numeric: tabular-nums;
  pointer-events: none;
  user-select: none;
}
.sw-ws-spinner {
  flex: none;
  display: block;
  animation: sw-ws-spin 1.05s linear infinite;
}
@media (hover: hover) {
  [data-row-key^="workspace:"]:hover .sw-ws-running-pill {
    display: none;
  }
}
[data-row-key^="workspace:"][class*="menuOpen"] .sw-ws-running-pill {
  display: none;
}

/* 工作区右侧 HoverCard 内嵌「正在运行会话概览」（宿主 HoverCard 在浅/深色主题下均为深色反色浮层，显式使用高对比亮色） */
.sw-ws-hover-running {
  margin-top: 8px;
  padding-top: 8px;
  border-top: 1px solid rgb(255 255 255 / 14%);
  display: flex;
  flex-direction: column;
  gap: 5px;
  max-width: 260px;
  min-width: 0;
  color: #f4f4f5;
  color-scheme: dark;
  font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", sans-serif;
}
.sw-ws-hover-head {
  display: flex;
  align-items: center;
  gap: 5px;
  font-size: 11.5px;
  font-weight: 600;
  line-height: 16px;
  color: #7dd3fc;
}
.sw-ws-hover-list {
  display: flex;
  flex-direction: column;
  gap: 3px;
  min-width: 0;
}
.sw-ws-hover-item {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  font-size: 12px;
  line-height: 17px;
  color: #e4e4e7;
}
.sw-ws-hover-dot {
  flex: none;
  width: 5px;
  height: 5px;
  border-radius: 999px;
  background: #7dd3fc;
}
.sw-ws-hover-title {
  min-width: 0;
  flex: 1;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: #f4f4f5;
}
.sw-ws-hover-sub {
  flex: none;
  font-size: 10.5px;
  color: #b4b4be;
  white-space: nowrap;
}
.sw-ws-hover-more {
  font-size: 11px;
  line-height: 15px;
  color: #a1a1aa;
  padding-left: 11px;
}

@media (prefers-reduced-motion: reduce) {
  :where(.sw-backdrop, .sw-settings) * {
    transition: none !important;
    animation: none !important;
  }
  .sw-ws-spinner {
    animation: none !important;
  }
}
`;

export function ensureWeaveStyles(): void {
  if (typeof document === "undefined") return;
  const existing = document.getElementById(WEAVE_STYLE_ID);
  if (existing) {
    existing.textContent = WEAVE_CSS;
    return;
  }
  const style = document.createElement("style");
  style.id = WEAVE_STYLE_ID;
  style.textContent = WEAVE_CSS;
  document.head.appendChild(style);
}
