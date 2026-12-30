// Which adapter reads which store.

import type { ConnectStore } from '../core/grocery-ports.js';
import { nemligGateway } from './nemlig.js';
import { nettoGateway } from './netto.js';

const GATEWAYS = { nemlig: nemligGateway, netto: nettoGateway } as const;

export const connectStore: ConnectStore = (store, session, renewed) =>
  GATEWAYS[store](fetch, session, renewed);
