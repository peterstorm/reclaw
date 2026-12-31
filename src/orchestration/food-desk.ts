// The food desk: a request of the user in, an answer for the chat out. No model is asked.

import { match } from 'ts-pattern';
import { BANK_TIME_ZONE } from '../core/bank.js';
import { localDate } from '../core/clock.js';
import { basketMessage, filledMessage, pricedMessage } from '../core/food-answer.js';
import { type FoodPlanSettings, describeFoodPlanError } from '../core/food-plan-note.js';
import { WEEKEND_DAYS, fridayFrom } from '../core/food-plan.js';
import type { FoodRequest } from '../core/food-request.js';
import { describeMealError } from '../core/meals.js';
import type { Result } from '../core/types.js';
import {
  type FillError,
  type FoodPlanPorts,
  atStore,
  fillBasket,
  localTime,
  suggestFoodPlan,
} from './food-plan.js';

export type FoodDesk = (request: FoodRequest) => Promise<string>;

type DeskError = FillError | { readonly kind: 'note'; readonly reason: string };

const describe = (error: DeskError): string =>
  match(error)
    .with({ kind: 'note' }, ({ reason }) => reason)
    .with(
      { kind: 'unknown-wish' },
      ({ names }) => `these dishes have no ${names.join(', ')}. Nothing was added.`,
    )
    .otherwise(describeMealError);

const told = <T>(answer: Result<T, DeskError>, say: (value: T) => string): string =>
  answer.ok ? say(answer.value) : `🍲 That did not work: ${describe(answer.error)}`;

const price = async (
  ports: FoodPlanPorts,
  settings: FoodPlanSettings,
  { id, portions }: Extract<FoodRequest, { kind: 'price' }>,
): Promise<string> =>
  told(
    await atStore(ports, (store) => store.recipe(id, portions ?? settings.people * WEEKEND_DAYS)),
    (recipe) => pricedMessage(recipe, settings),
  );

const fill = async (
  ports: FoodPlanPorts,
  { organicFirst, atHome }: FoodPlanSettings,
  { dishes, withBurgers, buyAlso, leaveOut, notOrganic }: Extract<FoodRequest, { kind: 'fill' }>,
): Promise<string> => {
  const filled = await fillBasket(ports, {
    recipes: dishes,
    products: [],
    wishes: { organicFirst: organicFirst && !notOrganic, atHome, buyAlso, leaveOut },
  });
  if (!filled.ok) return told(filled, () => '');
  const slots = await atStore(ports, (store) => store.slots(8));
  return filledMessage({
    ...filled.value,
    withBurgers,
    friday: fridayFrom(localDate(ports.now(), BANK_TIME_ZONE)),
    // unread-failure: the basket is filled, and the user sees the times when choosing one
    slots: slots.ok ? slots.value : [],
    now: localTime(ports.now()),
  });
};

/** Each request opens its own ports, and closes them when it is answered. */
export const foodDesk =
  (withPorts: <T>(work: (ports: FoodPlanPorts) => Promise<T>) => Promise<T>): FoodDesk =>
  (request) =>
    withPorts(async (ports) => {
      if (request.kind === 'plan') return told(await suggestFoodPlan(ports), (plan) => plan);
      if (request.kind === 'basket')
        return told(await atStore(ports, (store) => store.basket()), basketMessage);
      const settings = await ports.readSettings();
      if (!settings.ok)
        return told(
          { ok: false, error: { kind: 'note', reason: describeFoodPlanError(settings.error) } },
          () => '',
        );
      return request.kind === 'price'
        ? price(ports, settings.value, request)
        : fill(ports, settings.value, request);
    });
