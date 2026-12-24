import { getStore } from '@netlify/blobs'; import { createHost } from '../../server/netlify.js'; import site from '../../server/site.js';
let host;
export default (req, context) => (host ??= createHost(site, { store: getStore({ name: 'site', consistency: 'strong' }) })).handle(req, { ip: context.ip });
export const config = { path: '/api/*' };
