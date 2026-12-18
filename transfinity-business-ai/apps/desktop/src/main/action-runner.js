'use strict';
/**
 * Executes the permitted desktop actions (shared/actions.js) through injected operating-system
 * functions. This is the ONLY place where the app opens a browser, shows a notification, writes
 * the clipboard or opens a folder — and it does so only for an authorised, enabled action.
 *
 * `os` is injected (Electron shell/clipboard/Notification in production, fakes in unit tests):
 *   { openExternal(url):Promise, openPath(path):Promise<string>, writeClipboard(text), showNotification({title, body, onClick}), downloadsPath():string }
 */
const { authorizeAction, describeAction, ACTION_SOURCES } = require('../shared/actions');
const { isAllowedExternalUrl } = require('../shared/urls');

function createActionRunner({ os, log, getSettings, getLastAnswer }) {
  /**
   * @param {string} id
   * @param {object} params
   * @param {string} source who asked: ui | typed | voice | tray | hotkey | system
   * @param {{onClick?:()=>void}} [extra] trusted extras supplied by the main process only
   */
  async function run(id, params, source, extra = {}) {
    const src = ACTION_SOURCES.includes(source) ? source : 'ui';
    const settings = getSettings();
    const auth = authorizeAction(id, params, settings);
    if (!auth.ok) {
      log.append({ action: String(id).slice(0, 60), source: src, ok: false, code: auth.code });
      return { ok: false, code: auth.code, message: auth.message };
    }
    try {
      switch (auth.kind) {
        case 'open_web': {
          // Second, independent check right before the OS call.
          if (!isAllowedExternalUrl(auth.url, settings.webUrl)) throw new Error('URL is not on the configured web address');
          await os.openExternal(auth.url);
          break;
        }
        case 'notification':
          os.showNotification({ title: auth.params.title, body: auth.params.body, onClick: extra.onClick });
          break;
        case 'clipboard': {
          const text = getLastAnswer();
          if (!text) {
            log.append({ action: id, source: src, ok: false, code: 'nothing_to_copy' });
            return { ok: false, code: 'nothing_to_copy', message: 'There is no answer to copy yet.' };
          }
          os.writeClipboard(text);
          break;
        }
        case 'folder': {
          const err = await os.openPath(os.downloadsPath());
          if (err) throw new Error(err);
          break;
        }
        default:
          throw new Error('Unsupported action kind');
      }
    } catch (err) {
      log.append({ action: id, source: src, ok: false, code: 'failed', error: String(err && err.message).slice(0, 200) });
      return { ok: false, code: 'failed', message: `Could not do that: ${err.message}` };
    }
    // Notification text is business data: it is shown, never written to the local log.
    log.append({ action: id, source: src, ok: true, ...(auth.kind === 'open_web' ? { params: auth.params } : {}) });
    return { ok: true, id, params: auth.params, message: describeAction(id, auth.params, settings.language) };
  }

  return { run };
}

module.exports = { createActionRunner };
