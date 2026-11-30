import { expect, fn, userEvent } from "@lushly-dev/specimen/test";
import type { Meta, StoryObj } from "@lushly-dev/specimen/types";

import "../listbox/violet-listbox.define";
import "../option/violet-option.define";
import "./violet-collection-state.define";
import type { VioletCollectionState, VioletCollectionStateValue } from "./violet-collection-state";

type CollectionStateStoryArgs = {
  state: VioletCollectionStateValue;
  loadingLabel: string;
  emptyHeading: string;
  emptyMessage: string;
  errorHeading: string;
  errorMessage: string;
  suggestion: string;
  retryable: boolean;
  retryLabel: string;
  busy: boolean;
};

function renderCollection(args: CollectionStateStoryArgs): HTMLElement {
  const wrapper = document.createElement("div");
  wrapper.style.maxInlineSize = "28rem";
  const region = document.createElement("violet-collection-state") as VioletCollectionState;
  region.setAttribute("state", args.state);
  region.setAttribute("loading-label", args.loadingLabel);
  region.setAttribute("empty-heading", args.emptyHeading);
  region.setAttribute("empty-message", args.emptyMessage);
  if (args.errorHeading) region.setAttribute("error-heading", args.errorHeading);
  region.setAttribute("error-message", args.errorMessage);
  region.setAttribute("suggestion", args.suggestion);
  region.setAttribute("retry-label", args.retryLabel);
  region.retryable = args.retryable;
  region.busy = args.busy;

  const list = document.createElement("violet-listbox");
  list.setAttribute("label", "Greetings");
  for (const name of ["Ada Lovelace", "Grace Hopper", "Katherine Johnson"]) {
    const option = document.createElement("violet-option");
    option.textContent = name;
    list.append(option);
  }
  region.append(list);
  wrapper.append(region);
  return wrapper;
}

const meta = {
  title: "Components/Collection State",
  component: "violet-collection-state",
  tags: ["autodocs"],
  parameters: {
    docs: {
      description: {
        component:
          "The loading, ready, empty and error states of a list or search region. The list goes in the default slot and shows only when ready; empty reads as a plain status and error as an alert.",
      },
    },
  },
  argTypes: {
    state: { control: "inline-radio", options: ["loading", "ready", "empty", "error"] },
  },
  args: {
    state: "ready",
    loadingLabel: "Loading greetings",
    emptyHeading: "No greetings yet",
    emptyMessage: "Greetings people send you will show up here.",
    errorHeading: "",
    errorMessage: "Could not load greetings: the server did not answer.",
    suggestion: "Check your connection, then retry.",
    retryable: true,
    retryLabel: "Retry",
    busy: false,
  },
  render: renderCollection,
} satisfies Meta<CollectionStateStoryArgs>;

export default meta;

type Story = StoryObj<CollectionStateStoryArgs>;

export const Overview: Story = {};

export const Loading: Story = {
  args: { state: "loading" },
};

export const Empty: Story = {
  args: { state: "empty" },
};

export const Failed: Story = {
  args: { state: "error", errorHeading: "Greetings are unavailable", retryLabel: "Try again" },
  play: async ({ canvasElement }) => {
    const region = canvasElement.querySelector("violet-collection-state") as VioletCollectionState;
    const onRetry = fn();
    region.addEventListener("retry", onRetry);
    const notice = region.shadowRoot?.querySelector("violet-error-notice");
    const retry = notice?.shadowRoot?.querySelector<HTMLElement>('[part="retry-button"]');
    await userEvent.click(retry as HTMLElement);
    await expect(onRetry).toHaveBeenCalledTimes(1);
  },
};

export const Retrying: Story = {
  args: { state: "error", busy: true },
};

export const PatternCollectionPopulated: Story = {
  parameters: {
    specimen: {
      patternSetup: { library: "afd-defaults", pattern: "collection-states", setup: "populated" },
    },
  },
  args: { state: "ready" },
};

export const PatternCollectionEmpty: Story = {
  parameters: {
    specimen: {
      patternSetup: { library: "afd-defaults", pattern: "collection-states", setup: "empty" },
    },
  },
  args: { state: "empty" },
};

export const PatternCollectionFailed: Story = {
  parameters: {
    specimen: {
      patternSetup: { library: "afd-defaults", pattern: "collection-states", setup: "failed" },
    },
  },
  args: { state: "error" },
};
