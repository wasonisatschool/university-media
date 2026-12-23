import { start } from './core.js';
import site from './site.js';
start(site, Number(process.env.PORT ?? 4104));
