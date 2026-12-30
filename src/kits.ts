// Ready-made rules for software that many people use. They only say what
// reads: such a page asks for its data with requests that look like changes.
import type { Rule, Site } from './rules.ts';

const reads = (id: string, name: string, path: string, when?: { [field: string]: string[] }): Rule => ({ id, name, match: { method: 'POST', path, ...when ? { when } : {} }, then: 'read', fields: {}, others: 'show' });
export const KITS: { [name: string]: { title: string; repeats?: Site['repeats']; pages?: string[]; rules: Rule[] } } = {
  odoo: { title: 'Odoo', rules: [
    // The method counts, and not the address: Odoo itself only looks at what the request says inside.
    reads('odoo-read', 'Odoo: read records', '/web/dataset/call_kw/*/*', { 'params.method': ['read', 'web_read', 'search', 'search_read', 'web_search_read', 'search_count', 'read_group', 'web_read_group', 'formatted_read_group', 'read_progress_bar', 'fields_get', 'get_views', 'get_view', 'name_search', 'web_name_search', 'name_get', 'default_get', 'onchange', 'has_group', 'has_access', 'check_access_rights', 'get_formview_action', 'get_formview_id', 'search_panel_select_range', 'search_panel_select_multi_range', 'retrieve_dashboard'] }),
    reads('odoo-short', 'Odoo: read records (short address)', '/web/dataset/call_kw', { 'params.method': ['read', 'web_read', 'search_read', 'web_search_read', 'search_count', 'fields_get', 'get_views', 'name_search', 'onchange', 'has_group'] }),
    reads('odoo-action', 'Odoo: open a page', '/web/action/load'), reads('odoo-crumbs', 'Odoo: names of the pages before', '/web/action/load_breadcrumbs'),
    reads('odoo-session', 'Odoo: who is signed in', '/web/session/get_session_info'),
    reads('odoo-mail', 'Odoo: read messages', '/mail/data'), reads('odoo-thread', 'Odoo: read a conversation', '/mail/thread/messages'), reads('odoo-chat', 'Odoo: read a chat', '/discuss/channel/messages'), reads('odoo-inbox', 'Odoo: read the inbox', '/mail/inbox/messages'),
    { ...reads('odoo-seen', 'Odoo: mark a chat as seen', '/discuss/channel/mark_as_read') }, reads('odoo-fetched', 'Odoo: mark a chat as loaded', '/web/dataset/call_kw/*/*', { 'params.method': ['channel_fetched'] }),
    { ...reads('odoo-online', 'Odoo: look the company up on the internet', '/web/dataset/call_kw/*/*', { 'params.method': ['iap_enrich_auto'] }), then: 'stop' },
  ] },
  // PHP uses the last value of a name. The first link or form only leads to a question on the page: "Yes" there is what counts.
  dolibarr: { title: 'Dolibarr', repeats: 'last', pages: ['valid', 'delete', 'edit'].map(action => `/fourn/facture/card.php?id=*&action=${action}&token=*`), rules: [reads('dolibarr-prepare', 'Dolibarr: prepare a payment', '/fourn/facture/paiement.php', { action: ['add_paiement'] })] },
};
