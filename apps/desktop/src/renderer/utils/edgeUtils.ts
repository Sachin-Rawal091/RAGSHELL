import type { Connection, Edge, MarkerType, Node, OnConnectStartParams } from "@xyflow/react";
import { NodeManifest, PORT_COLORS, PortType } from "../types";

export const DEFAULT_EDGE_COLOR = "#38bdf8";
export const DEFAULT_EDGE_STROKE_WIDTH = 2.5;

export interface ConnectionValidationResult {
  valid: boolean;
  reason: string | null;
  sourcePortType: PortType | null;
  targetPortType: PortType | null;
}

export interface ActiveConnectionInfo {
  nodeId: string;
  handleId: string;
  handleType: "source" | "target";
  portType: PortType | null;
}

export interface ConnectionEndpoints {
  source: string;
  target: string;
  sourceHandle?: string | null;
  targetHandle?: string | null;
}

function isManifestObject(value: unknown): value is NodeManifest {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Partial<NodeManifest>;
  return (
    typeof candidate.id === "string" &&
    Array.isArray(candidate.inputs) &&
    Array.isArray(candidate.outputs)
  );
}

export function lookupManifest(
  manifests: Record<string, NodeManifest>,
  id: string | null | undefined
): NodeManifest | null {
  if (!id || typeof id !== "string" || !Object.prototype.hasOwnProperty.call(manifests, id)) {
    return null;
  }
  const candidate = manifests[id];
  return isManifestObject(candidate) ? candidate : null;
}

/**
 * Resolves the NodeManifest for a ReactFlow node from the manifests map or inline node data.
 */
export function getNodeManifest(
  node: Node | undefined,
  manifests: Record<string, NodeManifest>
): NodeManifest | null {
  if (!node || !node.data || typeof node.data !== "object") {
    return null;
  }

  const data = node.data as Record<string, unknown>;
  if (typeof data.manifestId === "string") {
    const matched = lookupManifest(manifests, data.manifestId);
    if (matched) return matched;
  }

  if (isManifestObject(data.manifest)) {
    return lookupManifest(manifests, data.manifest.id) ?? data.manifest;
  }

  return null;
}

/**
 * Resolves the declared PortType for a node handle in either source (output) or target (input) direction.
 */
export function getPortTypeForHandle(
  nodes: Node[],
  manifests: Record<string, NodeManifest>,
  nodeId: string | null | undefined,
  handleId: string | null | undefined,
  handleType: "source" | "target"
): PortType | null {
  if (!nodeId || !handleId) return null;
  const node = nodes.find((n) => n.id === nodeId);
  const manifest = getNodeManifest(node, manifests);
  if (!manifest) return null;

  const ports = handleType === "source" ? manifest.outputs : manifest.inputs;
  const matched = ports.find((port) => port.name === handleId);
  return matched ? matched.type : null;
}

/**
 * Builds active connection metadata when a user initiates drag-to-connect or click-to-connect.
 */
export function resolveConnectionFromStart(
  params: OnConnectStartParams,
  nodes: Node[],
  manifests: Record<string, NodeManifest>
): ActiveConnectionInfo | null {
  if (
    !params.nodeId ||
    !params.handleId ||
    (params.handleType !== "source" && params.handleType !== "target")
  ) {
    return null;
  }

  const portType = getPortTypeForHandle(
    nodes,
    manifests,
    params.nodeId,
    params.handleId,
    params.handleType
  );

  return {
    nodeId: params.nodeId,
    handleId: params.handleId,
    handleType: params.handleType,
    portType,
  };
}

/**
 * Validates a proposed or existing connection strictly against node manifests and port types.
 */
export function validateConnection(
  connection: ConnectionEndpoints,
  nodes: Node[],
  manifests: Record<string, NodeManifest>
): ConnectionValidationResult {
  if (!connection.source || !connection.target) {
    return {
      valid: false,
      reason: "Missing source or target node",
      sourcePortType: null,
      targetPortType: null,
    };
  }

  if (connection.source === connection.target) {
    return {
      valid: false,
      reason: "Cannot connect a node to itself",
      sourcePortType: null,
      targetPortType: null,
    };
  }

  const sourceNode = nodes.find((n) => n.id === connection.source);
  const targetNode = nodes.find((n) => n.id === connection.target);
  if (!sourceNode || !targetNode) {
    return {
      valid: false,
      reason: "Source or target node not found",
      sourcePortType: null,
      targetPortType: null,
    };
  }

  const sourceManifest = getNodeManifest(sourceNode, manifests);
  const targetManifest = getNodeManifest(targetNode, manifests);
  if (!sourceManifest || !targetManifest) {
    return {
      valid: false,
      reason: "Node manifest not found",
      sourcePortType: null,
      targetPortType: null,
    };
  }

  const sourcePort = sourceManifest.outputs.find(
    (port) => port.name === connection.sourceHandle
  );
  const targetPort = targetManifest.inputs.find(
    (port) => port.name === connection.targetHandle
  );

  if (!sourcePort || !targetPort) {
    return {
      valid: false,
      reason: !sourcePort
        ? "Source output port not found"
        : "Target input port not found",
      sourcePortType: sourcePort ? sourcePort.type : null,
      targetPortType: targetPort ? targetPort.type : null,
    };
  }

  if (sourcePort.type !== targetPort.type) {
    return {
      valid: false,
      reason: `Incompatible port types: ${sourcePort.type} -> ${targetPort.type}`,
      sourcePortType: sourcePort.type,
      targetPortType: targetPort.type,
    };
  }

  return {
    valid: true,
    reason: null,
    sourcePortType: sourcePort.type,
    targetPortType: targetPort.type,
  };
}

/**
 * Checks whether a candidate port handle can legally connect with the active connection drag/click.
 * Uses validateConnection directly so UI highlighting stays aligned with drop enforcement.
 */
export function canConnectToActive(
  activeConnection: ActiveConnectionInfo | null,
  candidateNodeId: string,
  candidateHandleId: string,
  candidateHandleType: "source" | "target",
  nodes: Node[],
  manifests: Record<string, NodeManifest>
): boolean {
  if (!activeConnection) return false;
  if (activeConnection.handleType === candidateHandleType) return false;

  const proposed: ConnectionEndpoints =
    activeConnection.handleType === "source"
      ? {
          source: activeConnection.nodeId,
          sourceHandle: activeConnection.handleId,
          target: candidateNodeId,
          targetHandle: candidateHandleId,
        }
      : {
          source: candidateNodeId,
          sourceHandle: candidateHandleId,
          target: activeConnection.nodeId,
          targetHandle: activeConnection.handleId,
        };

  return validateConnection(proposed, nodes, manifests).valid;
}

/**
 * Returns the visual stroke color assigned to a PortType.
 */
export function getPortColor(portType: PortType | null | undefined): string {
  return (portType && PORT_COLORS[portType]) || DEFAULT_EDGE_COLOR;
}

function buildDeterministicEdgeId(connection: ConnectionEndpoints): string {
  return `xy-edge__${connection.source}${connection.sourceHandle ?? ""}-${connection.target}${connection.targetHandle ?? ""}`;
}

function getControlFlowEdgeMeta(
  sourceHandle: string | null | undefined,
  baseColor: string
): { label?: string; stroke: string; strokeDasharray?: string } {
  if (sourceHandle === "retry_query") {
    return { label: "retry", stroke: "#f59e0b", strokeDasharray: "6 4" };
  }
  if (sourceHandle === "final_context" || sourceHandle === "final_query") {
    return { label: "done", stroke: baseColor };
  }
  if (sourceHandle === "primary_context" || sourceHandle === "primary_query") {
    return { label: "primary", stroke: baseColor };
  }
  if (sourceHandle === "fallback_context" || sourceHandle === "fallback_query") {
    return { label: "fallback", stroke: "#f97316", strokeDasharray: "4 3" };
  }
  return { stroke: baseColor };
}

/**
 * Builds or decorates a ReactFlow Edge with typed color, animation, and closed arrow marker.
 * Preserves existing edge ID and metadata when an existing edge is provided.
 */
export function buildTypedEdge(
  connection: ConnectionEndpoints | Edge,
  nodes: Node[],
  manifests: Record<string, NodeManifest>,
  existingEdge?: Edge
): Edge {
  const sourcePortType = getPortTypeForHandle(
    nodes,
    manifests,
    connection.source,
    connection.sourceHandle,
    "source"
  );
  const targetPortType = getPortTypeForHandle(
    nodes,
    manifests,
    connection.target,
    connection.targetHandle,
    "target"
  );
  const color = getPortColor(sourcePortType ?? targetPortType);
  const cfMeta = getControlFlowEdgeMeta(connection.sourceHandle, color);

  const baseEdge: Partial<Edge> = existingEdge
    ? existingEdge
    : "id" in connection
      ? connection
      : {};

  const edgeId =
    existingEdge?.id ??
    ("id" in connection && typeof connection.id === "string"
      ? connection.id
      : buildDeterministicEdgeId(connection));

  const nextStyle: Record<string, any> = {
    ...(baseEdge.style ?? {}),
    stroke: cfMeta.stroke,
    strokeWidth: DEFAULT_EDGE_STROKE_WIDTH,
  };
  if (cfMeta.strokeDasharray) {
    nextStyle.strokeDasharray = cfMeta.strokeDasharray;
  } else {
    delete nextStyle.strokeDasharray;
  }

  return {
    ...baseEdge,
    id: edgeId,
    source: connection.source,
    target: connection.target,
    sourceHandle: connection.sourceHandle ?? null,
    targetHandle: connection.targetHandle ?? null,
    label: cfMeta.label,
    ...(cfMeta.label
      ? {
          labelStyle: { fill: "#f8fafc", fontSize: 10, fontWeight: 700 },
          labelBgStyle: {
            fill: "#0f172a",
            fillOpacity: 0.92,
            stroke: cfMeta.stroke,
            strokeWidth: 1,
          },
          labelBgPadding: [5, 2] as [number, number],
          labelBgBorderRadius: 4,
        }
      : {
          labelStyle: undefined,
          labelBgStyle: undefined,
        }),
    animated: true,
    style: nextStyle,
    markerEnd: {
      type: "arrowclosed" as MarkerType,
      color: cfMeta.stroke,
      width: 18,
      height: 18,
    },
  };
}

function sameTargetHandle(edge: Edge, connection: ConnectionEndpoints): boolean {
  return (
    edge.target === connection.target &&
    (edge.targetHandle ?? null) === (connection.targetHandle ?? null)
  );
}

function sameEndpoints(edge: Edge, connection: ConnectionEndpoints): boolean {
  return (
    edge.source === connection.source &&
    (edge.sourceHandle ?? null) === (connection.sourceHandle ?? null) &&
    sameTargetHandle(edge, connection)
  );
}

/**
 * Validates a new connection and supports multi-source fan-in onto a target handle
 * (required for Agentic RAG retry loops and Router branch merges) while deduplicating
 * identical endpoint pairs atomically.
 */
export function applyUniqueTargetConnection(
  connection: Connection,
  edges: Edge[],
  nodes: Node[],
  manifests: Record<string, NodeManifest>
): Edge[] {
  if (!validateConnection(connection, nodes, manifests).valid) {
    return edges;
  }

  const matchingExisting = edges.find((edge) => sameEndpoints(edge, connection));
  const filtered = edges.filter((edge) => !sameEndpoints(edge, connection));
  const nextEdge = buildTypedEdge(connection, nodes, manifests, matchingExisting);
  return [...filtered, nextEdge];
}

/**
 * Validates an edge reconnection, updates endpoint styling/labels cleanly, and
 * preserves distinct upstream fan-in wires on the target handle.
 */
export function applyEdgeReconnect(
  oldEdge: Edge,
  newConnection: Connection,
  edges: Edge[],
  nodes: Node[],
  manifests: Record<string, NodeManifest>
): Edge[] {
  if (!validateConnection(newConnection, nodes, manifests).valid) {
    return edges;
  }

  const filtered = edges.filter(
    (edge) =>
      edge.id !== oldEdge.id && !sameEndpoints(edge, newConnection)
  );
  const cleanedStyle = { ...(oldEdge.style ?? {}) } as Record<string, any>;
  delete cleanedStyle.strokeDasharray;
  const reconnectedEdge = buildTypedEdge(newConnection, nodes, manifests, {
    ...oldEdge,
    label: undefined,
    style: cleanedStyle,
    source: newConnection.source,
    target: newConnection.target,
    sourceHandle: newConnection.sourceHandle ?? null,
    targetHandle: newConnection.targetHandle ?? null,
  });

  return [...filtered, reconnectedEdge];
}

/**
 * Applies uniform typed port colors and directional arrow markers across an existing edge list.
 * Preserves all existing edge IDs and metadata.
 */
export function decorateEdgesWithPortColors(
  edges: Edge[],
  nodes: Node[],
  manifests: Record<string, NodeManifest>
): Edge[] {
  return edges.map((edge) => buildTypedEdge(edge, nodes, manifests, edge));
}
