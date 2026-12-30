// Which adapter reads which store.

import type { ConnectStore } from '../core/grocery-ports.js';
import { coopGateway } from './coop.js';
import { nemligGateway } from './nemlig.js';
import { nettoGateway } from './netto.js';
import { paced } from './store-request.js';

const GATEWAYS = { nemlig: nemligGateway, netto: nettoGateway, coop: coopGateway } as const;

export const connectStore: ConnectStore = (store, session, renewed) =>
  GATEWAYS[store](paced(fetch), session, renewed);
