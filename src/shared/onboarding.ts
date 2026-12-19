import { HostServices, SessionService, ToolingError } from './models';
import { requireBackend } from './session';

/**
 * The platform's guided onboarding checklist, read and changed as the signed-in person.
 *
 * The platform decides which steps a person sees, their order, where each is done and whether it
 * is done: `GET /api/v1/onboarding/` returns them, and `POST /api/v1/onboarding/steps/{key}/`
 * changes one and returns the whole checklist again. The platform sends no words. Devtools adds
 * the words of every step it knows, the same as Command Center's, so that every host and its
 * model say the same thing; a step it does not know is left out, as Command Center leaves it out.
 */

export const ONBOARDING_STATUSES = ['todo', 'in_progress', 'failed', 'done'] as const;
export const ONBOARDING_SCOPES = ['organization', 'user'] as const;
/** Where the person does the step: in Command Center, or in their code assistant through a MainSequence plugin. */
export const ONBOARDING_PLACES = ['command_center', 'harness'] as const;
export const ONBOARDING_COMPLETED_HOWS = ['recorded', 'marked'] as const;
export const ONBOARDING_STEP_ACTIONS = ['mark_done', 'turn_off', 'turn_on', 'redo'] as const;

export type OnboardingStatus = (typeof ONBOARDING_STATUSES)[number];
export type OnboardingScope = (typeof ONBOARDING_SCOPES)[number];
export type OnboardingPlace = (typeof ONBOARDING_PLACES)[number];
export type OnboardingCompletedHow = (typeof ONBOARDING_COMPLETED_HOWS)[number];
export type OnboardingStepAction = (typeof ONBOARDING_STEP_ACTIONS)[number];

export type OnboardingStep = {
  key: string;
  scope: OnboardingScope;
  place: OnboardingPlace;
  status: OnboardingStatus;
  turnedOff: boolean;
  completedAt: string | null;
  completedHow: OnboardingCompletedHow | null;
  /** The step's place in the checklist, from 1, among the steps devtools knows. */
  number: number;
  title: string;
  description: string;
  /** What the step's status mark says: its status, or "Turned off" whenever it is turned off. */
  label: string;
  /** The heading of its section: "You" for the person's own steps, "Organization" for the Organization's. */
  scopeLabel: string;
  /** Where it is done when that is not the code assistant ("In Command Center"); null for a step done in the code assistant. */
  placeLabel: string | null;
  /** The person's actions for the step in its state, in the order to show them. */
  actions: { action: OnboardingStepAction; label: string }[];
};

export type OnboardingChecklist = {
  steps: OnboardingStep[];
  /** Steps done, among those that are not turned off. */
  done: number;
  /** Steps that are not turned off. */
  total: number;
  /** The first step neither done nor turned off, else the last step; null without steps. */
  currentStepKey: string | null;
  /** True when every step is done or turned off. */
  settled: boolean;
};

export type OnboardingRequest = { backend?: string; expectedAccount?: string } & (
  | { action: 'onboarding' }
  | { action: 'onboarding-step'; stepKey: string; stepAction: OnboardingStepAction }
  | { action: 'onboarding-link'; commandCenterUrl: string }
);

export const ONBOARDING_ACTIONS = ['onboarding', 'onboarding-step', 'onboarding-link'] as const;
export function isOnboardingAction(action: unknown): action is OnboardingRequest['action'] {
  return typeof action === 'string' && (ONBOARDING_ACTIONS as readonly string[]).includes(action);
}

/** The words of each step devtools knows: Command Center's own, so both applications say the same thing. */
const STEP_WORDS: Record<string, { title: string; description: string }> = {
  connect_code_assistant: { title: 'Connect your code assistant', description: 'Install the Main Sequence plugin in Codex or Claude and sign in.' },
  connect_cloud: { title: "Connect your organization's cloud", description: 'The products run in a cloud account your organization owns.' },
};
const STATUS_LABELS: Record<OnboardingStatus, string> = { todo: 'To do', in_progress: 'In progress', failed: 'Failed', done: 'Done' };
const SCOPE_LABELS: Record<OnboardingScope, string> = { user: 'You', organization: 'Organization' };
const PLACE_LABELS: Record<OnboardingPlace, string | null> = { command_center: 'In Command Center', harness: null };
const ACTION_LABELS: Record<OnboardingStepAction, string> = { mark_done: 'Mark as done', turn_off: 'Turn off', turn_on: 'Turn on', redo: 'Redo' };
const STEP_KEY = /^[a-z][a-z0-9_]{0,63}$/;

export function knownOnboardingStep(key: string): boolean {
  return Object.hasOwn(STEP_WORDS, key);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function isOneOf<V extends string>(values: readonly V[], value: unknown): value is V {
  return typeof value === 'string' && (values as readonly string[]).includes(value);
}

type ParsedStep = Omit<OnboardingStep, 'number' | 'title' | 'description' | 'label' | 'scopeLabel' | 'placeLabel' | 'actions'>;

/** A step as the platform sends it, or null when a field cannot be read (Command Center leaves such a step out too). */
function parseStep(value: unknown): ParsedStep | null {
  if (!isRecord(value) || typeof value.key !== 'string' || !value.key) return null;
  const completedAt = value.completed_at ?? null, completedHow = value.completed_how ?? null;
  if (!isOneOf(ONBOARDING_SCOPES, value.scope) || !isOneOf(ONBOARDING_PLACES, value.place) || !isOneOf(ONBOARDING_STATUSES, value.status)
    || typeof value.turned_off !== 'boolean' || (completedAt !== null && typeof completedAt !== 'string')
    || (completedHow !== null && !isOneOf(ONBOARDING_COMPLETED_HOWS, completedHow))) return null;
  return { key: value.key, scope: value.scope, place: value.place, status: value.status, turnedOff: value.turned_off, completedAt, completedHow };
}

function stepActions(step: ParsedStep): OnboardingStep['actions'] {
  const actions: OnboardingStepAction[] = step.turnedOff ? ['turn_on'] : step.status === 'done' ? ['redo'] : ['mark_done', 'turn_off'];
  return actions.map(action => ({ action, label: ACTION_LABELS[action] }));
}

/**
 * The checklist from the platform's body, with each known step's words, in the platform's order.
 * Throws `API_ERROR` for anything but an object with a `steps` list; a step that cannot be read, or
 * that devtools has no words for, is left out.
 */
export function parseOnboardingChecklist(value: unknown): OnboardingChecklist {
  if (!isRecord(value) || !Array.isArray(value.steps)) throw new ToolingError('API_ERROR', 'The backend returned an onboarding checklist that could not be read.');
  const parsed = value.steps.map(parseStep).filter((step): step is ParsedStep => step !== null && knownOnboardingStep(step.key));
  const steps = parsed.map((step, index): OnboardingStep => ({
    ...step, number: index + 1, ...STEP_WORDS[step.key],
    label: step.turnedOff ? 'Turned off' : STATUS_LABELS[step.status],
    scopeLabel: SCOPE_LABELS[step.scope], placeLabel: PLACE_LABELS[step.place], actions: stepActions(step),
  }));
  const counted = steps.filter(step => !step.turnedOff), pending = steps.filter(step => !step.turnedOff && step.status !== 'done');
  return { steps, done: counted.filter(step => step.status === 'done').length, total: counted.length,
    currentStepKey: (pending[0] ?? steps.at(-1))?.key ?? null, settled: pending.length === 0 };
}

/** One line for the result summary, which a model reads too. */
export function onboardingSummary(checklist: OnboardingChecklist): string {
  if (!checklist.steps.length) return 'There are no onboarding steps to show.';
  const counts = `${checklist.done} of ${checklist.total} onboarding steps done.`;
  const current = checklist.steps.find(step => step.key === checklist.currentStepKey);
  if (checklist.settled || !current) return `${counts} Every step is done or turned off.`;
  // A step done in the code assistant says nothing about where it is done: it is done here.
  return `${counts} Next: step ${current.number}, ${current.title}${current.place === 'command_center' ? ', done in Command Center' : ''}.`;
}

function validString(value: unknown): value is string {
  return typeof value === 'string' && !!value.trim() && !/[\r\n\0]/.test(value);
}

export function validateOnboardingRequest(request: OnboardingRequest): void {
  if (request.backend !== undefined && typeof request.backend !== 'string') throw new ToolingError('INVALID_REQUEST', 'Backend must be a URL string.');
  if (request.action === 'onboarding-step') {
    if (typeof request.stepKey !== 'string' || !STEP_KEY.test(request.stepKey)) throw new ToolingError('INVALID_REQUEST', 'Name the onboarding step by its key.');
    if (!isOneOf(ONBOARDING_STEP_ACTIONS, request.stepAction)) throw new ToolingError('INVALID_REQUEST', `The step action must be one of ${ONBOARDING_STEP_ACTIONS.join(', ')}.`);
  }
  if (request.action === 'onboarding-link' && !validString(request.commandCenterUrl)) throw new ToolingError('INVALID_REQUEST', 'Set the Command Center URL in the settings to open Command Center.');
}

/** Command Center's own address, where every `command_center` step is done. Only HTTP(S) without credentials. */
export function commandCenterAppUrl(commandCenterUrl: string): string {
  let url: URL;
  try { url = new URL(commandCenterUrl.trim()); } catch { throw new ToolingError('INVALID_REQUEST', 'Enter an absolute Command Center URL.'); }
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) throw new ToolingError('INVALID_REQUEST', 'Links must use HTTP(S) without embedded credentials.');
  url.pathname = '/app'; url.search = ''; url.hash = '';
  return url.href;
}

const ONBOARDING_PATH = '/api/v1/onboarding/';

/** The signed-in person's checklist. Requests go through the given session, so an account-bound session keeps its account. */
export class OnboardingClient {
  readonly backend: string;
  constructor(private readonly session: Pick<SessionService, 'request'>, backend: string, private readonly signal?: AbortSignal) { this.backend = requireBackend(backend); }

  /** `GET /api/v1/onboarding/`. A person without an Organization is answered `FORBIDDEN`. */
  async read(): Promise<OnboardingChecklist> {
    this.signal?.throwIfAborted();
    return parseOnboardingChecklist(await this.session.request(this.backend, 'GET', ONBOARDING_PATH));
  }

  /**
   * `POST /api/v1/onboarding/steps/{key}/`: the answer is the whole checklist. A step the person
   * does not see any more is answered 404; the checklist is then read again and returned with
   * `stale: true`, so the host shows the list the platform has now.
   */
  async act(stepKey: string, stepAction: OnboardingStepAction): Promise<{ checklist: OnboardingChecklist; stale: boolean }> {
    if (!STEP_KEY.test(stepKey) || !isOneOf(ONBOARDING_STEP_ACTIONS, stepAction)) throw new ToolingError('INVALID_REQUEST', 'Name an onboarding step and one of its actions.');
    this.signal?.throwIfAborted();
    try {
      return { checklist: parseOnboardingChecklist(await this.session.request(this.backend, 'POST', `${ONBOARDING_PATH}steps/${encodeURIComponent(stepKey)}/`, { action: stepAction })), stale: false };
    } catch (error) {
      if (!(error instanceof ToolingError) || error.httpStatus !== 404) throw error;
      return { checklist: await this.read(), stale: true };
    }
  }
}

/** `onboarding-link`: opens Command Center, where the `command_center` steps are done. It needs no session. */
export async function openCommandCenter(commandCenterUrl: string, host: Pick<HostServices, 'openBrowser'>) {
  const url = commandCenterAppUrl(commandCenterUrl);
  if (!await host.openBrowser(url)) throw new ToolingError('BROWSER_FAILED', 'Command Center could not open.');
  return { status: 'success' as const, summary: 'Command Center opened in the browser.', data: { url } };
}

/** The `onboarding` and `onboarding-step` actions for `createDevTools().dispatch()`. */
export async function runOnboardingAction(request: Exclude<OnboardingRequest, { action: 'onboarding-link' }>, client: OnboardingClient) {
  if (request.action === 'onboarding') {
    const checklist = await client.read();
    return { status: 'success' as const, summary: onboardingSummary(checklist), data: checklist };
  }
  const { checklist, stale } = await client.act(request.stepKey, request.stepAction);
  if (stale) return { status: 'failure' as const, summary: 'That step is not on your checklist any more; the checklist was read again.',
    error: { code: 'INVALID_REQUEST' as const, message: 'That step is not on your checklist any more.' }, data: checklist };
  return { status: 'success' as const, summary: onboardingSummary(checklist), data: checklist };
}
