// Which adapter reads which store.

import type { ConnectStore } from '../core/grocery-ports.js';
import type { MealStore } from '../core/meals.js';
import { coopGateway } from './coop.js';
import { nemligMeals } from './nemlig-meals.js';
import { nemligGateway } from './nemlig.js';
import { nettoGateway } from './netto.js';
import { paced } from './store-request.js';

const GATEWAYS = { nemlig: nemligGateway, netto: nettoGateway, coop: coopGateway } as const;

export const connectStore: ConnectStore = (store, session, renewed) =>
  GATEWAYS[store](paced(fetch), session, renewed);

/** Only nemlig.com sells recipes and delivers. */
export const connectMeals = (session: string, renewed: (session: string) => void): MealStore =>
  nemligMeals(paced(fetch), session, renewed);
