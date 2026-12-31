// The food desk: a request of the user in, an answer for the chat out. No model is asked.

import { BANK_TIME_ZONE } from '../core/bank.js';
import { localDate } from '../core/clock.js';
import { basketMessage, filledMessage, pricedMessage } from '../core/food-answer.js';
import { type FoodPlanSettings, describeFoodPlanError } from '../core/food-plan-note.js';
import { SLOT_DAYS, WEEKEND_DAYS, fridayFrom } from '../core/food-plan.js';
import type { FoodRequest } from '../core/food-request.js';
import { describeMealError } from '../core/meals.js';
import { type Result, err } from '../core/types.js';
import {
  type FillError,
  type FoodPlanPorts,
  atStore,
  describeFillError,
  describePlanFailure,
  fillBasket,
  localTime,
  suggestFoodPlan,
} from './food-plan.js';

export type FoodDesk = (request: FoodRequest) => Promise<string>;

const failed = (reason: string): string => `🍲 That did not work: ${reason}`;

const told = <T>(answer: Result<T, FillError>, say: (value: T) => string): string =>
  answer.ok ? say(answer.value) : failed(describeFillError(answer.error));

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
  settings: FoodPlanSettings,
  {
    dishes,
    beside,
    withBurgers,
    buyAlso,
    leaveOut,
    notOrganic,
  }: Extract<FoodRequest, { kind: 'fill' }>,
): Promise<string> => {
  const filled = await fillBasket(ports, {
    recipes: dishes,
    beside,
    products: [],
    wishes: {
      organicFirst: settings.organicFirst && !notOrganic,
      atHome: settings.atHome,
      buyAlso,
      leaveOut,
    },
  });
  if (!filled.ok) return failed(describeFillError(filled.error));
  const slots = await atStore(ports, (store) => store.slots(SLOT_DAYS));
  return filledMessage({
    ...filled.value,
    settings,
    withBurgers,
    friday: fridayFrom(localDate(ports.now(), BANK_TIME_ZONE)),
    slots: slots.ok ? slots : err(describeMealError(slots.error)),
    now: localTime(ports.now()),
  });
};

/** Each request opens its own ports, and closes them when it is answered. */
export const foodDesk =
  (withPorts: <T>(work: (ports: FoodPlanPorts) => Promise<T>) => Promise<T>): FoodDesk =>
  (request) =>
    withPorts(async (ports) => {
      if (request.kind === 'plan') {
        const plan = await suggestFoodPlan(ports);
        return plan.ok ? plan.value.text : failed(describePlanFailure(plan.error));
      }
      if (request.kind === 'basket')
        return told(await atStore(ports, (store) => store.basket()), basketMessage);
      const settings = await ports.readSettings();
      if (!settings.ok) return failed(describeFoodPlanError(settings.error));
      return request.kind === 'price'
        ? price(ports, settings.value, request)
        : fill(ports, settings.value, request);
    });
