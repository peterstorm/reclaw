// Which dishes were suggested and which went into the basket, so that they do not come back too soon.
// Adapter: src/infra/dish-history.ts.

import type { PastDish } from './food-plan.js';
import type { IsoDate } from './iso-date.js';

export type DishHistory = {
  /** Add a dish; the same one on the same day once. */
  readonly remember: (dish: PastDish) => void;
  /** Those of the days before this one: a retry must not see what the first try suggested. */
  readonly before: (day: IsoDate) => readonly PastDish[];
  readonly close: () => void;
};
