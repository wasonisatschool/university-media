// 每天台灣時間凌晨 3:40 備份
import { getStore } from '@netlify/blobs'; import { createHost } from '../../server/netlify.js'; import site from '../../server/site.js';
export default async () => { console.log('已備份', await createHost(site, { store: getStore({ name: 'site', consistency: 'strong' }) }).backup()); };
export const config = { schedule: '40 19 * * *' };
