import { cdp, server } from "vitest/browser";

interface FrameTree {
  frame: { id: string; url: string };
  childFrames?: FrameTree[];
}

export interface AxNode {
  role?: { value?: string };
  name?: { value?: string };
  description?: { value?: string };
}

export const isChromium = server.browser === "chromium";

function findFrame(tree: FrameTree, url: string): string | undefined {
  if (tree.frame.url === url) {
    return tree.frame.id;
  }
  for (const child of tree.childFrames ?? []) {
    const found = findFrame(child, url);
    if (found) {
      return found;
    }
  }
  return undefined;
}

/**
 * Reads Chromium's accessibility tree for the current spec frame so tests can verify the
 * computed accessible description that assistive technology receives.
 */
export async function getAxNodes(): Promise<AxNode[]> {
  const session = cdp() as unknown as {
    send(method: string, params?: object): Promise<unknown>;
  };
  const { frameTree } = (await session.send("Page.getFrameTree")) as { frameTree: FrameTree };
  const frameId = findFrame(frameTree, location.href);
  const { nodes } = (await session.send("Accessibility.getFullAXTree", { frameId })) as {
    nodes: AxNode[];
  };
  return nodes;
}

export async function findAxDescription(
  predicate: (node: AxNode) => boolean,
): Promise<string | undefined> {
  const nodes = await getAxNodes();
  return nodes.find(predicate)?.description?.value;
}
