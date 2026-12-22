/**
 * A layered (Sugiyama-style) layout for the dependency graph, left to right: work that blocks
 * stands to the left of the work it blocks. Pure and deterministic, so the same tasks and
 * relations always draw the same picture, and a sync that changes nothing moves nothing.
 *
 * 1. Edges that close a cycle are turned round (and drawn as such), so what is left is acyclic.
 * 2. Each node takes the layer after its deepest blocker; a root pulls up beside what it blocks.
 * 3. Edges spanning layers pass through virtual points, one per layer they cross.
 * 4. Barycenter sweeps with adjacent swaps order each layer to cut crossings.
 * 5. Each layer's nodes move toward their neighbours, in order and apart (isotonic regression).
 *
 * Weakly connected components are laid out apart and stacked, largest first; nodes with no
 * edges at all go in a grid beneath them.
 *
 * A group (a parent and the subtasks drawn inside it) is laid out on its own first, and then
 * takes part as one box the size of its contents. An edge between a subtask and something
 * outside its group runs to the group's edge through a port: a point pinned to the group's
 * first or last layer, so the edge finds its way between the subtasks before it rather than
 * over them.
 */

export type LayoutEdge = { from: string; to: string };

export type LayoutOptions = {
  nodeWidth: number;
  nodeHeight: number;
  /** Between one layer's nodes and the next layer's. */
  layerGap: number;
  /** Between nodes stacked in a layer. */
  nodeGap: number;
  /** Between stacked components, and above the isolated nodes' grid. */
  componentGap: number;
  /** Columns of the isolated nodes' grid; by default as wide as the widest component. */
  isolatedColumns?: number;
  /** A group's title band, above its contents. */
  groupHeader: number;
  /** Around a group's contents, beside and below them. */
  groupPadding: number;
  /** Between a group's ports and the subtasks they lead to. */
  portGap: number;
};

export const DEFAULT_LAYOUT: LayoutOptions = {
  nodeWidth: 232,
  nodeHeight: 92,
  layerGap: 88,
  nodeGap: 20,
  componentGap: 56,
  groupHeader: 44,
  groupPadding: 14,
  portGap: 28,
};

/** Each group's id (a node of its own, drawn as the box) and the ids drawn inside it. */
export type LayoutGroups = ReadonlyMap<string, readonly string[]>;

type Size = { width: number; height: number };

export type Point = { x: number; y: number };

export type PositionedNode = {
  id: string;
  /** The node's top left corner. */
  x: number;
  y: number;
  width: number;
  height: number;
  /** Inside a group: its group's layer, order and component, and its own within the group. */
  layer: number;
  /** The node's place within its layer, top to bottom. */
  order: number;
  /** Its component, in stacking order; isolated nodes have `-1`. */
  component: number;
  /** The group it is drawn inside. */
  group?: string;
  inner?: { layer: number; order: number };
};

export type RoutedEdge = {
  from: string;
  to: string;
  /** From the blocker's side to the blocked task's, in the edge's own direction. */
  points: Point[];
  /** The edge closes a cycle, so it runs back against the layers. */
  reversed: boolean;
};

export type GraphLayout = {
  nodes: Map<string, PositionedNode>;
  edges: RoutedEdge[];
  width: number;
  height: number;
};

/** Edges once each, between known, distinct nodes, in the order first given. */
export function cleanEdges(ids: readonly string[], edges: readonly LayoutEdge[]): LayoutEdge[] {
  const known = new Set(ids);
  const seen = new Set<string>();
  const result: LayoutEdge[] = [];
  for (const edge of edges) {
    if (edge.from === edge.to || !known.has(edge.from) || !known.has(edge.to)) continue;
    const key = `${edge.from}\n${edge.to}`;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(edge);
  }
  return result;
}

/**
 * The edges with those that close a cycle turned round, found by a depth-first walk in the
 * order the nodes and edges are given. A pair of tasks blocking each other keeps one edge
 * forward and one reversed. The result has no cycles.
 */
export function breakCycles(
  ids: readonly string[],
  edges: readonly LayoutEdge[],
): (LayoutEdge & { reversed: boolean })[] {
  const out = new Map<string, number[]>();
  for (const id of ids) out.set(id, []);
  edges.forEach((edge, index) => {
    out.get(edge.from)?.push(index);
  });
  const reversed = new Array<boolean>(edges.length).fill(false);
  const state = new Map<string, 'open' | 'done'>();
  for (const root of ids) {
    if (state.has(root)) continue;
    // An explicit stack, so a long chain of blockers cannot overflow the call stack.
    const stack: { id: string; next: number }[] = [{ id: root, next: 0 }];
    state.set(root, 'open');
    while (stack.length > 0) {
      const top = stack[stack.length - 1]!;
      const outgoing = out.get(top.id)!;
      if (top.next >= outgoing.length) {
        state.set(top.id, 'done');
        stack.pop();
        continue;
      }
      const index = outgoing[top.next++]!;
      const target = edges[index]!.to;
      const seen = state.get(target);
      if (seen === 'open') reversed[index] = true;
      else if (seen === undefined) {
        state.set(target, 'open');
        stack.push({ id: target, next: 0 });
      }
    }
  }
  return edges.map((edge, index) =>
    reversed[index]
      ? { from: edge.to, to: edge.from, reversed: true }
      : { from: edge.from, to: edge.to, reversed: false },
  );
}

/** A topological order of an acyclic graph, taking the earliest given node whenever free. */
export function topologicalOrder(ids: readonly string[], edges: readonly LayoutEdge[]): string[] {
  const rank = new Map(ids.map((id, index) => [id, index]));
  const indegree = new Map(ids.map((id) => [id, 0]));
  const out = new Map<string, string[]>(ids.map((id) => [id, []]));
  for (const edge of edges) {
    out.get(edge.from)!.push(edge.to);
    indegree.set(edge.to, indegree.get(edge.to)! + 1);
  }
  const ready = ids.filter((id) => indegree.get(id) === 0);
  const order: string[] = [];
  while (ready.length > 0) {
    // Few nodes are free at once; keeping the queue sorted keeps the order the given one.
    ready.sort((a, b) => rank.get(a)! - rank.get(b)!);
    const id = ready.shift()!;
    order.push(id);
    for (const next of out.get(id)!) {
      const left = indegree.get(next)! - 1;
      indegree.set(next, left);
      if (left === 0) ready.push(next);
    }
  }
  return order;
}

/**
 * Each node's layer: one past its deepest predecessor, so a layer counts how many steps of
 * blockers stand before it. A root then moves up to just before the nearest node it points
 * to, so a lone blocker sits beside the work it holds up rather than far off at the start.
 */
export function assignLayers(ids: readonly string[], edges: readonly LayoutEdge[]) {
  const order = topologicalOrder(ids, edges);
  const preds = new Map<string, string[]>(ids.map((id) => [id, []]));
  const succs = new Map<string, string[]>(ids.map((id) => [id, []]));
  for (const edge of edges) {
    preds.get(edge.to)!.push(edge.from);
    succs.get(edge.from)!.push(edge.to);
  }
  const layer = new Map<string, number>();
  for (const id of order) {
    let at = 0;
    for (const pred of preds.get(id)!) at = Math.max(at, layer.get(pred)! + 1);
    layer.set(id, at);
  }
  for (const id of [...order].reverse()) {
    if (preds.get(id)!.length > 0 || succs.get(id)!.length === 0) continue;
    const nearest = Math.min(...succs.get(id)!.map((next) => layer.get(next)!));
    layer.set(id, Math.max(layer.get(id)!, nearest - 1));
  }
  return layer;
}

/** Weakly connected components with at least one edge, and the nodes with none. */
export function components(ids: readonly string[], edges: readonly LayoutEdge[]) {
  const parent = new Map(ids.map((id) => [id, id]));
  const find = (id: string): string => {
    let root = id;
    while (parent.get(root) !== root) root = parent.get(root)!;
    // Path halving keeps later finds short.
    let at = id;
    while (parent.get(at) !== root) {
      const next = parent.get(at)!;
      parent.set(at, root);
      at = next;
    }
    return root;
  };
  const linked = new Set<string>();
  for (const edge of edges) {
    linked.add(edge.from);
    linked.add(edge.to);
    const a = find(edge.from);
    const b = find(edge.to);
    if (a !== b) parent.set(b, a);
  }
  const groups = new Map<string, string[]>();
  const isolated: string[] = [];
  for (const id of ids) {
    if (!linked.has(id)) {
      isolated.push(id);
      continue;
    }
    const root = find(id);
    const group = groups.get(root);
    if (group) group.push(id);
    else groups.set(root, [id]);
  }
  const rank = new Map(ids.map((id, index) => [id, index]));
  const grouped = [...groups.values()].sort(
    (a, b) => b.length - a.length || rank.get(a[0]!)! - rank.get(b[0]!)!,
  );
  return { components: grouped, isolated };
}

/** How many pairs of edges between two adjacent layers cross, given each node's position. */
export function countCrossings(
  pairs: readonly (readonly [number, number])[],
  lowerSize: number,
): number {
  // Sorted by the upper end, the crossings are the inversions among the lower ends.
  const sorted = [...pairs].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const tree = new Array<number>(lowerSize + 1).fill(0);
  let crossings = 0;
  let seen = 0;
  for (const [, lower] of sorted) {
    let below = 0;
    for (let index = lower + 1; index > 0; index -= index & -index) below += tree[index]!;
    crossings += seen - below;
    for (let index = lower + 1; index <= lowerSize; index += index & -index) tree[index]! += 1;
    seen += 1;
  }
  return crossings;
}

type Virtual = {
  layers: string[][];
  /** Each node's neighbours in the layer before and after. */
  up: Map<string, string[]>;
  down: Map<string, string[]>;
  /** The chain of nodes each acyclic edge passes through, ends included. */
  chains: string[][];
  dummy: Set<string>;
};

function virtualGraph(
  ids: readonly string[],
  edges: readonly LayoutEdge[],
  layer: Map<string, number>,
): Virtual {
  const depth = Math.max(0, ...ids.map((id) => layer.get(id)!)) + 1;
  const layers: string[][] = Array.from({ length: depth }, () => []);
  const up = new Map<string, string[]>();
  const down = new Map<string, string[]>();
  const dummy = new Set<string>();
  const add = (id: string, at: number) => {
    layers[at]!.push(id);
    up.set(id, []);
    down.set(id, []);
  };
  for (const id of ids) add(id, layer.get(id)!);
  const chains = edges.map((edge, index) => {
    const from = layer.get(edge.from)!;
    const to = layer.get(edge.to)!;
    const chain = [edge.from];
    for (let at = from + 1; at < to; at++) {
      const id = `\u0000${index}:${at}`;
      dummy.add(id);
      add(id, at);
      chain.push(id);
    }
    chain.push(edge.to);
    for (let step = 1; step < chain.length; step++) {
      down.get(chain[step - 1]!)!.push(chain[step]!);
      up.get(chain[step]!)!.push(chain[step - 1]!);
    }
    return chain;
  });
  return { layers, up, down, chains, dummy };
}

/**
 * A first order for each layer: a depth-first walk from the roots, so a chain's nodes start
 * level with each other and the sweeps begin from somewhere sensible.
 */
function initialOrder(graph: Virtual, ids: readonly string[]) {
  const visited = new Set<string>();
  const sequence = new Map<string, number>();
  const visit = (root: string) => {
    const stack = [root];
    while (stack.length > 0) {
      const id = stack.pop()!;
      if (visited.has(id)) continue;
      visited.add(id);
      sequence.set(id, sequence.size);
      const next = graph.down.get(id)!;
      for (let index = next.length - 1; index >= 0; index--) stack.push(next[index]!);
    }
  };
  for (const id of ids) if (graph.up.get(id)!.length === 0) visit(id);
  for (const layer of graph.layers) for (const id of layer) visit(id);
  return graph.layers.map((layer) =>
    [...layer].sort((a, b) => sequence.get(a)! - sequence.get(b)!),
  );
}

function totalCrossings(layers: string[][], down: Map<string, string[]>) {
  let total = 0;
  for (let at = 0; at + 1 < layers.length; at++) {
    const position = new Map(layers[at + 1]!.map((id, index) => [id, index]));
    const pairs: [number, number][] = [];
    layers[at]!.forEach((id, index) => {
      for (const next of down.get(id)!) pairs.push([index, position.get(next)!]);
    });
    total += countCrossings(pairs, layers[at + 1]!.length);
  }
  return total;
}

function barycenterSweep(layers: string[][], graph: Virtual, downward: boolean) {
  const result = layers.map((layer) => [...layer]);
  const range = downward
    ? Array.from({ length: result.length - 1 }, (_, index) => index + 1)
    : Array.from({ length: result.length - 1 }, (_, index) => result.length - 2 - index);
  for (const at of range) {
    const fixed = result[downward ? at - 1 : at + 1]!;
    const position = new Map(fixed.map((id, index) => [id, index]));
    const neighbours = downward ? graph.up : graph.down;
    const keyed = result[at]!.map((id, index) => {
      const around = neighbours.get(id)!;
      const value =
        around.length === 0
          ? index * (fixed.length / Math.max(1, result[at]!.length))
          : around.reduce((sum, other) => sum + position.get(other)!, 0) / around.length;
      return { id, value, index };
    });
    keyed.sort((a, b) => a.value - b.value || a.index - b.index);
    result[at] = keyed.map((entry) => entry.id);
  }
  return result;
}

function crossingsBetween(upper: string[], lower: string[], down: Map<string, string[]>) {
  const position = new Map(lower.map((id, index) => [id, index]));
  const pairs: [number, number][] = [];
  upper.forEach((id, index) => {
    for (const next of down.get(id)!) {
      const at = position.get(next);
      if (at !== undefined) pairs.push([index, at]);
    }
  });
  return countCrossings(pairs, lower.length);
}

/** Swaps neighbours within a layer while that crosses fewer edges on either side. */
function transpose(layers: string[][], graph: Virtual) {
  let improved = true;
  let rounds = 0;
  while (improved && rounds < 8) {
    improved = false;
    rounds += 1;
    for (let at = 0; at < layers.length; at++) {
      const layer = layers[at]!;
      for (let index = 0; index + 1 < layer.length; index++) {
        const local = () =>
          (at > 0 ? crossingsBetween(layers[at - 1]!, layer, graph.down) : 0) +
          (at + 1 < layers.length ? crossingsBetween(layer, layers[at + 1]!, graph.down) : 0);
        const before = local();
        [layer[index], layer[index + 1]] = [layer[index + 1]!, layer[index]!];
        if (local() < before) improved = true;
        else [layer[index], layer[index + 1]] = [layer[index + 1]!, layer[index]!];
      }
    }
  }
}

function orderLayers(graph: Virtual, ids: readonly string[]) {
  let layers = initialOrder(graph, ids);
  let best = layers;
  let fewest = totalCrossings(layers, graph.down);
  for (let round = 0; round < 12 && fewest > 0; round++) {
    layers = barycenterSweep(layers, graph, round % 2 === 0);
    const crossings = totalCrossings(layers, graph.down);
    if (crossings < fewest) {
      fewest = crossings;
      best = layers;
    }
  }
  best = best.map((layer) => [...layer]);
  // Swapping costs a count per pair; on a large graph the sweeps alone are enough.
  if (fewest > 0 && graph.dummy.size + ids.length <= 400) transpose(best, graph);
  return best;
}

/**
 * Positions in order that are each at least `gaps[i]` past the one before, as close as they
 * can be to `desired` (least squares): pool adjacent violators over the shifted targets.
 */
export function placeInOrder(desired: readonly number[], gaps: readonly number[]): number[] {
  const offsets: number[] = [];
  let offset = 0;
  desired.forEach((_, index) => {
    if (index > 0) offset += gaps[index - 1]!;
    offsets.push(offset);
  });
  const blocks: { sum: number; count: number }[] = [];
  desired.forEach((value, index) => {
    blocks.push({ sum: value - offsets[index]!, count: 1 });
    while (blocks.length > 1) {
      const last = blocks[blocks.length - 1]!;
      const before = blocks[blocks.length - 2]!;
      if (before.sum / before.count <= last.sum / last.count) break;
      blocks.pop();
      before.sum += last.sum;
      before.count += last.count;
    }
  });
  const result: number[] = [];
  for (const block of blocks) {
    const mean = block.sum / block.count;
    for (let step = 0; step < block.count; step++) result.push(mean + offsets[result.length]!);
  }
  return result;
}

function assignY(layers: string[][], graph: Virtual, options: LayoutOptions, size: SizeOf) {
  const height = (id: string) => (graph.dummy.has(id) ? 0 : size(id).height);
  const gap = (a: string, b: string) =>
    (height(a) + height(b)) / 2 +
    (graph.dummy.has(a) && graph.dummy.has(b) ? options.nodeGap / 2 : options.nodeGap);
  const gapsOf = (layer: string[]) => layer.slice(1).map((id, index) => gap(layer[index]!, id));
  const y = new Map<string, number>();
  for (const layer of layers) {
    const placed = placeInOrder(
      layer.map(() => 0),
      gapsOf(layer),
    );
    layer.forEach((id, index) => {
      y.set(id, placed[index]!);
    });
  }
  const relax = (at: number, sides: Map<string, string[]>[]) => {
    const layer = layers[at]!;
    const desired = layer.map((id) => {
      const around = sides.flatMap((side) => side.get(id)!);
      if (around.length === 0) return y.get(id)!;
      // The median, which an outlying neighbour does not drag away from the rest.
      const values = around.map((other) => y.get(other)!).sort((a, b) => a - b);
      const middle = Math.floor(values.length / 2);
      return values.length % 2 === 1
        ? values[middle]!
        : (values[middle - 1]! + values[middle]!) / 2;
    });
    const placed = placeInOrder(desired, gapsOf(layer));
    layer.forEach((id, index) => {
      y.set(id, placed[index]!);
    });
  };
  for (let round = 0; round < 6; round++) {
    for (let at = 1; at < layers.length; at++) relax(at, [graph.up]);
    for (let at = layers.length - 2; at >= 0; at--) relax(at, [graph.down]);
  }
  for (let at = 0; at < layers.length; at++) relax(at, [graph.up, graph.down]);
  return y;
}

type SizeOf = (id: string) => Size;
/** Ports: zero-sized points pinned to the first layer (`in`) or the last (`out`). */
type Ports = ReadonlyMap<string, 'in' | 'out'>;

/** A routed edge as one flat layout draws it, with how many of its first points leave its source. */
type FlatEdge = RoutedEdge & { lead: number };

type FlatLayout = {
  nodes: Map<string, PositionedNode>;
  edges: FlatEdge[];
  width: number;
  height: number;
};

function layoutComponent(
  ids: string[],
  edges: LayoutEdge[],
  options: LayoutOptions,
  component: number,
  size: SizeOf,
  ports: Ports,
) {
  const acyclic = breakCycles(ids, edges);
  const layer = assignLayers(ids, acyclic);
  if (ports.size > 0) {
    // Ports stand at the group's edges, so an edge reaching one passes the subtasks between.
    let last = 0;
    for (const id of ids) if (ports.get(id) !== 'out') last = Math.max(last, layer.get(id)!);
    for (const edge of acyclic)
      if (ports.get(edge.to) === 'out') last = Math.max(last, layer.get(edge.from)! + 1);
    for (const id of ids) {
      const port = ports.get(id);
      if (port) layer.set(id, port === 'in' ? 0 : last);
    }
  }
  const graph = virtualGraph(ids, acyclic, layer);
  const layers = orderLayers(graph, ids);
  const center = assignY(layers, graph, options, size);
  let top = Number.POSITIVE_INFINITY;
  let bottom = Number.NEGATIVE_INFINITY;
  for (const [id, value] of center) {
    const half = graph.dummy.has(id) ? 0 : size(id).height / 2;
    top = Math.min(top, value - half);
    bottom = Math.max(bottom, value + half);
  }
  // Each layer is as wide as its widest node; a layer of ports only is a line, set close.
  const widths = layers.map((members) =>
    Math.max(0, ...members.filter((id) => !graph.dummy.has(id)).map((id) => size(id).width)),
  );
  const lefts: number[] = [];
  widths.forEach((width, at) => {
    if (at === 0) lefts.push(0);
    else {
      const before = widths[at - 1]!;
      const gap = before === 0 || width === 0 ? options.portGap : options.layerGap;
      lefts.push(lefts[at - 1]! + before + gap);
    }
  });
  const nodes = new Map<string, PositionedNode>();
  layers.forEach((members, at) => {
    let order = 0;
    for (const id of members) {
      if (graph.dummy.has(id)) continue;
      const { width, height } = size(id);
      nodes.set(id, {
        id,
        x: lefts[at]!,
        y: center.get(id)! - top - height / 2,
        width,
        height,
        layer: at,
        order: order++,
        component,
      });
    }
  });
  const layerOf = (id: string) => layer.get(id) ?? Number(id.slice(id.lastIndexOf(':') + 1));
  const routed: FlatEdge[] = acyclic.map((edge, index) => {
    const chain = graph.chains[index]!;
    const points: Point[] = [];
    let lead = 1;
    chain.forEach((id, step) => {
      const y = center.get(id)! - top;
      const at = layerOf(id);
      const left = lefts[at]!;
      const right = left + widths[at]!;
      if (step === 0) {
        points.push({ x: left + size(id).width, y });
        // A node narrower than its layer leaves level, past the wider ones beside it.
        if (size(id).width < widths[at]!) {
          points.push({ x: right, y });
          lead = 2;
        }
      } else if (step === chain.length - 1) points.push({ x: left, y });
      else if (widths[at]! <= options.nodeWidth) points.push({ x: (left + right) / 2, y });
      // Through a layer wider than a card (a group's), level from one side to the other.
      else points.push({ x: left, y }, { x: right, y });
    });
    return edge.reversed
      ? {
          from: edge.to,
          to: edge.from,
          points: points.reverse(),
          reversed: true,
          lead: 1,
        }
      : { from: edge.from, to: edge.to, points, reversed: false, lead };
  });
  const width = layers.length > 0 ? lefts.at(-1)! + widths.at(-1)! : 0;
  return { nodes, edges: routed, width, height: bottom - top };
}

/**
 * Lays out nodes of any size with no groups: components stacked, largest first, and the
 * isolated nodes packed in rows beneath them.
 */
function layoutFlat(
  ids: readonly string[],
  edges: readonly LayoutEdge[],
  options: LayoutOptions,
  size: SizeOf,
  ports: Ports = new Map(),
  isolatedColumns = options.isolatedColumns,
): FlatLayout {
  const split = components(ids, edges);
  const nodes = new Map<string, PositionedNode>();
  const routed: FlatEdge[] = [];
  const stride = options.nodeWidth + options.layerGap;
  let top = 0;
  let width = 0;
  split.components.forEach((members, index) => {
    const inside = new Set(members);
    const own = edges.filter((edge) => inside.has(edge.from));
    const laid = layoutComponent(members, own, options, index, size, ports);
    const shift = (point: Point) => ({ x: point.x, y: point.y + top });
    for (const node of laid.nodes.values()) nodes.set(node.id, { ...node, y: node.y + top });
    for (const edge of laid.edges) routed.push({ ...edge, points: edge.points.map(shift) });
    top += laid.height + options.componentGap;
    width = Math.max(width, laid.width);
  });
  if (split.isolated.length > 0) {
    const columns = Math.max(
      1,
      isolatedColumns ??
        Math.max(
          Math.round((width + options.layerGap) / stride),
          Math.ceil(Math.sqrt(split.isolated.length * 2)),
        ),
    );
    // Rows as wide as that many cards, or the widest component; a group wider takes a row.
    const room = Math.max(width, columns * stride - options.layerGap);
    let x = 0;
    let row = 0;
    let column = 0;
    let rowHeight = 0;
    let used = 0;
    for (const id of split.isolated) {
      const box = size(id);
      if (column > 0 && x + box.width > room) {
        top += rowHeight + options.nodeGap;
        x = 0;
        row += 1;
        column = 0;
        rowHeight = 0;
      }
      nodes.set(id, {
        id,
        x,
        y: top,
        width: box.width,
        height: box.height,
        layer: column,
        order: row,
        component: -1,
      });
      used = Math.max(used, x + box.width);
      x += box.width + options.layerGap;
      column += 1;
      rowHeight = Math.max(rowHeight, box.height);
    }
    width = Math.max(width, used);
    top += rowHeight + options.componentGap;
  }
  const height = Math.max(0, top - options.componentGap);
  return { nodes, edges: routed, width: Math.max(0, width), height };
}

/** Each node's strongly connected component, so an edge inside one is part of a real cycle. */
function cycleGroups(ids: readonly string[], edges: readonly LayoutEdge[]) {
  const out = new Map<string, string[]>(ids.map((id) => [id, []]));
  for (const edge of edges) out.get(edge.from)?.push(edge.to);
  const index = new Map<string, number>();
  const low = new Map<string, number>();
  const group = new Map<string, number>();
  const stack: string[] = [];
  const onStack = new Set<string>();
  let counter = 0;
  for (const root of ids) {
    if (index.has(root)) continue;
    // Tarjan's walk with an explicit stack of frames.
    const frames: { id: string; next: number }[] = [{ id: root, next: 0 }];
    index.set(root, counter);
    low.set(root, counter++);
    stack.push(root);
    onStack.add(root);
    while (frames.length > 0) {
      const frame = frames[frames.length - 1]!;
      const outgoing = out.get(frame.id)!;
      if (frame.next < outgoing.length) {
        const next = outgoing[frame.next++]!;
        if (!index.has(next)) {
          index.set(next, counter);
          low.set(next, counter++);
          stack.push(next);
          onStack.add(next);
          frames.push({ id: next, next: 0 });
        } else if (onStack.has(next))
          low.set(frame.id, Math.min(low.get(frame.id)!, index.get(next)!));
        continue;
      }
      frames.pop();
      const parent = frames[frames.length - 1];
      if (parent) low.set(parent.id, Math.min(low.get(parent.id)!, low.get(frame.id)!));
      if (low.get(frame.id) === index.get(frame.id)) {
        let member: string;
        do {
          member = stack.pop()!;
          onStack.delete(member);
          group.set(member, index.get(frame.id)!);
        } while (member !== frame.id);
      }
    }
  }
  return group;
}

const portIn = (id: string) => `\u0001in:${id}`;
const portOut = (id: string) => `\u0001out:${id}`;

/**
 * Lays the graph out; nodes keep the order given wherever nothing else decides it. `groups`
 * draws each group's members inside it, one level deep.
 */
export function layoutGraph(
  ids: readonly string[],
  given: readonly LayoutEdge[],
  partial: Partial<LayoutOptions> = {},
  groups: LayoutGroups = new Map(),
): GraphLayout {
  const options = { ...DEFAULT_LAYOUT, ...partial };
  const unique = [...new Set(ids)];
  const edges = cleanEdges(unique, given);
  const card: Size = { width: options.nodeWidth, height: options.nodeHeight };
  const known = new Set(unique);

  // Each member in one group only, never a group itself.
  const owner = new Map<string, string>();
  const members = new Map<string, string[]>();
  for (const [group, list] of groups) {
    if (!known.has(group) || owner.has(group)) continue;
    const own: string[] = [];
    for (const id of list)
      if (known.has(id) && id !== group && !groups.has(id) && !owner.has(id)) {
        owner.set(id, group);
        own.push(id);
      }
    members.set(group, own);
  }
  if (members.size === 0) {
    const flat = layoutFlat(unique, edges, options, () => card);
    return {
      nodes: flat.nodes,
      edges: flat.edges.map(({ lead: _, ...edge }) => edge),
      width: flat.width,
      height: flat.height,
    };
  }

  const rep = (id: string) => owner.get(id) ?? id;
  const inner = new Map<string, LayoutEdge[]>([...members.keys()].map((id) => [id, []]));
  const ports = new Map<string, Map<string, 'in' | 'out'>>(
    [...members.keys()].map((id) => [id, new Map()]),
  );
  const top: LayoutEdge[] = [];
  for (const edge of edges) {
    const [from, to] = [rep(edge.from), rep(edge.to)];
    if (from === to) {
      // Between two of a group's members; a parent and its own subtask are not drawn.
      if (owner.has(edge.from) && owner.has(edge.to)) inner.get(from)!.push(edge);
      continue;
    }
    top.push({ from, to });
    if (owner.has(edge.from)) {
      ports.get(from)!.set(portOut(edge.from), 'out');
      inner.get(from)!.push({ from: edge.from, to: portOut(edge.from) });
    }
    if (owner.has(edge.to)) {
      ports.get(to)!.set(portIn(edge.to), 'in');
      inner.get(to)!.push({ from: portIn(edge.to), to: edge.to });
    }
  }

  // Each group's contents, and the box they make.
  const contents = new Map<string, FlatLayout>();
  const boxes = new Map<string, Size>();
  for (const [group, list] of members) {
    const own = ports.get(group)!;
    const laid = layoutFlat(
      [...list, ...own.keys()],
      cleanEdges([...list, ...own.keys()], inner.get(group)!),
      options,
      (id) => (own.has(id) ? { width: 0, height: 0 } : card),
      own,
      // Unlinked subtasks stand two abreast, keeping a group compact.
      Math.min(2, Math.max(1, list.length)),
    );
    contents.set(group, laid);
    boxes.set(
      group,
      list.length === 0
        ? { width: options.nodeWidth, height: options.groupHeader + options.groupPadding / 2 }
        : {
            width: Math.max(options.nodeWidth, laid.width + options.groupPadding * 2),
            height: options.groupHeader + laid.height + options.groupPadding,
          },
    );
  }

  const topIds = unique.filter((id) => !owner.has(id));
  const outer = layoutFlat(topIds, cleanEdges(topIds, top), options, (id) => boxes.get(id) ?? card);
  const nodes = new Map<string, PositionedNode>();
  const placedIn = new Map<string, Map<string, PositionedNode>>();
  for (const node of outer.nodes.values()) {
    nodes.set(node.id, node);
    const laid = contents.get(node.id);
    if (!laid) continue;
    const ox = node.x + options.groupPadding;
    const oy = node.y + options.groupHeader;
    const placed = new Map<string, PositionedNode>();
    for (const child of laid.nodes.values())
      placed.set(child.id, {
        ...child,
        x: child.x + ox,
        y: child.y + oy,
        layer: node.layer,
        order: node.order,
        component: node.component,
        group: node.id,
        inner: { layer: child.layer, order: child.order },
      });
    placedIn.set(node.id, placed);
    for (const child of placed.values())
      if (!ports.get(node.id)!.has(child.id)) nodes.set(child.id, child);
  }
  const shiftOf = (group: string) => {
    const box = outer.nodes.get(group)!;
    return (point: Point) => ({
      x: point.x + box.x + options.groupPadding,
      y: point.y + box.y + options.groupHeader,
    });
  };
  const innerRoute = (group: string, from: string, to: string) =>
    contents
      .get(group)!
      .edges.find((edge) => edge.from === from && edge.to === to)
      ?.points.map(shiftOf(group));
  const topRoute = new Map(outer.edges.map((edge) => [`${edge.from}\n${edge.to}`, edge]));
  const cycle = cycleGroups(unique, edges);
  const cyclic = (edge: LayoutEdge) => cycle.get(edge.from) === cycle.get(edge.to);
  const headerY = (group: string) => outer.nodes.get(group)!.y + options.groupHeader / 2;
  const portY = (group: string, port: string) => placedIn.get(group)?.get(port)?.y;

  const routed: RoutedEdge[] = [];
  for (const edge of edges) {
    const [from, to] = [rep(edge.from), rep(edge.to)];
    if (from === to) {
      if (!owner.has(edge.from) || !owner.has(edge.to)) continue;
      const found = contents
        .get(from)!
        .edges.find((route) => route.from === edge.from && route.to === edge.to);
      if (found)
        routed.push({
          from: edge.from,
          to: edge.to,
          points: found.points.map(shiftOf(from)),
          reversed: found.reversed,
        });
      continue;
    }
    const route = topRoute.get(`${from}\n${to}`);
    if (!route) continue;
    const points = route.points.map((point) => ({ ...point }));
    if (route.reversed) {
      // Against the flow it leaves and meets the boxes at their sides; red only for a real cycle.
      routed.push({ from: edge.from, to: edge.to, points, reversed: cyclic(edge) });
      continue;
    }
    const before: Point[] = [];
    const after: Point[] = [];
    const startY = owner.has(edge.from)
      ? portY(from, portOut(edge.from))
      : members.has(from)
        ? headerY(from)
        : undefined;
    if (startY !== undefined) for (let at = 0; at < route.lead; at++) points[at]!.y = startY;
    const endY = owner.has(edge.to)
      ? portY(to, portIn(edge.to))
      : members.has(to)
        ? headerY(to)
        : undefined;
    if (endY !== undefined) points[points.length - 1]!.y = endY;
    if (owner.has(edge.from))
      before.push(...(innerRoute(from, edge.from, portOut(edge.from)) ?? []));
    if (owner.has(edge.to)) after.push(...(innerRoute(to, portIn(edge.to), edge.to) ?? []));
    routed.push({
      from: edge.from,
      to: edge.to,
      points: [...before, ...points, ...after],
      reversed: false,
    });
  }
  return { nodes, edges: routed, width: outer.width, height: outer.height };
}

/**
 * An SVG path through an edge's points: a smooth S between each pair, leaving and entering
 * horizontally, so a chain reads as one flowing line. A reversed edge has its points the
 * other way round, and its curves bulge back accordingly.
 */
export function edgePath(points: readonly Point[]): string {
  if (points.length === 0) return '';
  const [first, ...rest] = points;
  let path = `M${round(first!.x)},${round(first!.y)}`;
  let previous = first!;
  for (const point of rest) {
    const bend = Math.max(24, Math.abs(point.x - previous.x) / 2);
    const direction = point.x >= previous.x ? 1 : -1;
    path +=
      ` C${round(previous.x + bend * direction)},${round(previous.y)}` +
      ` ${round(point.x - bend * direction)},${round(point.y)}` +
      ` ${round(point.x)},${round(point.y)}`;
    previous = point;
  }
  return path;
}

const round = (value: number) => Math.round(value * 10) / 10;
