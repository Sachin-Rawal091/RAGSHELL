import React, { useCallback, useContext, useMemo, useRef, useState } from "react";
import {
  ReactFlow,
  Background,
  Controls,
  Node,
  Edge,
  Connection,
  ConnectionLineType,
  OnNodesChange,
  OnEdgesChange,
  OnConnectStart,
  OnConnectEnd,
  ReactFlowInstance,
  applyNodeChanges,
  applyEdgeChanges,
  BackgroundVariant,
} from "@xyflow/react";
import "@xyflow/react/dist/style.css";
import { CustomNode } from "./CustomNode";
import { NodeManifest } from "../types";
import {
  ActiveConnectionInfo,
  DEFAULT_EDGE_STROKE_WIDTH,
  applyEdgeReconnect,
  applyUniqueTargetConnection,
  decorateEdgesWithPortColors,
  getPortColor,
  resolveConnectionFromStart,
  validateConnection,
} from "../utils/edgeUtils";

export interface ConnectionPreviewContextValue {
  activeConnection: ActiveConnectionInfo | null;
  nodes: Node[];
  manifests: Record<string, NodeManifest>;
}

const DEFAULT_PREVIEW_CONTEXT: ConnectionPreviewContextValue = {
  activeConnection: null,
  nodes: [],
  manifests: {},
};

const EMPTY_NODES: Node[] = [];

export const ConnectionPreviewContext = React.createContext<ConnectionPreviewContextValue>(
  DEFAULT_PREVIEW_CONTEXT
);

export function useConnectionPreview(): ConnectionPreviewContextValue {
  return useContext(ConnectionPreviewContext);
}

interface CanvasProps {
  nodes: Node[];
  edges: Edge[];
  onNodesChange: (nodes: Node[]) => void;
  onEdgesChange: (edges: Edge[]) => void;
  manifests: Record<string, NodeManifest>;
  onNodeSelect: (nodeId: string | null) => void;
  onDropNode: (nodeType: string, position: { x: number; y: number }) => void;
  onDeleteNode?: (nodeId: string) => void;
  canvasBackground?: "dots" | "grid" | "plain";
}

export const Canvas: React.FC<CanvasProps> = React.memo(({
  nodes,
  edges,
  onNodesChange,
  onEdgesChange,
  manifests,
  onNodeSelect,
  onDropNode,
  onDeleteNode,
  canvasBackground = "dots",
}) => {
  const nodeTypes = useMemo(() => ({ customNode: CustomNode }), []);
  const rfInstanceRef = useRef<ReactFlowInstance | null>(null);
  const [activeConnection, setActiveConnection] =
    useState<ActiveConnectionInfo | null>(null);

  // Only propagate node array into ConnectionPreviewContext while actively wiring ports
  const wiringNodes = activeConnection ? nodes : EMPTY_NODES;
  const previewContextValue = useMemo<ConnectionPreviewContextValue>(
    () => ({
      activeConnection,
      nodes: wiringNodes,
      manifests,
    }),
    [activeConnection, wiringNodes, manifests]
  );

  const nodesRef = useRef(nodes);
  nodesRef.current = nodes;
  const edgesRef = useRef(edges);
  edgesRef.current = edges;

  const handleNodesChange: OnNodesChange = useCallback(
    (changes) => {
      const currentNodes = nodesRef.current;
      const currentEdges = edgesRef.current;
      const removedNodeIds = new Set(
        changes
          .filter((c): c is Extract<typeof c, { type: "remove" }> => c.type === "remove")
          .map((c) => c.id)
      );
      if (removedNodeIds.size > 0) {
        onEdgesChange(
          currentEdges.filter(
            (e) => !removedNodeIds.has(e.source) && !removedNodeIds.has(e.target)
          )
        );
      }

      const updated = applyNodeChanges(changes, currentNodes);
      onNodesChange(updated);
    },
    [onNodesChange, onEdgesChange]
  );

  const handleEdgesChange: OnEdgesChange = useCallback(
    (changes) => {
      const updated = applyEdgeChanges(changes, edgesRef.current);
      onEdgesChange(updated);
    },
    [onEdgesChange]
  );

  const onNodesDelete = useCallback(
    (deletedNodes: Node[]) => {
      const deletedIds = new Set(deletedNodes.map((n) => n.id));
      onEdgesChange(
        edgesRef.current.filter((e) => !deletedIds.has(e.source) && !deletedIds.has(e.target))
      );
      deletedNodes.forEach((dn) => {
        if (onDeleteNode) onDeleteNode(dn.id);
      });
    },
    [onEdgesChange, onDeleteNode]
  );

  // Centralized port type compatibility check (Hard Rule 5 & 6)
  const isValidConnection = useCallback(
    (edge: Edge | Connection) => validateConnection(edge, nodesRef.current, manifests).valid,
    [manifests]
  );

  const onConnect = useCallback(
    (params: Connection) => {
      const currentEdges = edgesRef.current;
      const nextEdges = applyUniqueTargetConnection(
        params,
        currentEdges,
        nodesRef.current,
        manifests
      );
      if (nextEdges !== currentEdges) {
        onEdgesChange(nextEdges);
      }
      setActiveConnection(null);
    },
    [manifests, onEdgesChange]
  );

  const onReconnect = useCallback(
    (oldEdge: Edge, newConnection: Connection) => {
      const currentEdges = edgesRef.current;
      const nextEdges = applyEdgeReconnect(
        oldEdge,
        newConnection,
        currentEdges,
        nodesRef.current,
        manifests
      );
      if (nextEdges !== currentEdges) {
        onEdgesChange(nextEdges);
      }
      setActiveConnection(null);
    },
    [manifests, onEdgesChange]
  );

  const handleConnectStart: OnConnectStart = useCallback(
    (_event, params) => {
      setActiveConnection(resolveConnectionFromStart(params, nodesRef.current, manifests));
    },
    [manifests]
  );

  const handleConnectEnd: OnConnectEnd = useCallback(() => {
    setActiveConnection(null);
  }, []);

  const connectionLineStyle = useMemo(
    () => ({
      stroke: getPortColor(activeConnection?.portType),
      strokeWidth: DEFAULT_EDGE_STROKE_WIDTH,
    }),
    [activeConnection]
  );

  // Edge styling depends on node manifests/types only, not node (x, y) drag positions
  const nodeManifestSignature = useMemo(
    () =>
      nodes
        .map((n) => `${n.id}:${String((n.data as Record<string, unknown>)?.manifestId ?? "")}`)
        .join("|"),
    [nodes]
  );
  const structuralNodesForEdges = useMemo(
    () => nodesRef.current,
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [nodeManifestSignature]
  );
  const styledEdges = useMemo(
    () => decorateEdgesWithPortColors(edges, structuralNodesForEdges, manifests),
    [edges, structuralNodesForEdges, manifests]
  );

  const handleNodeClick = useCallback(
    (_event: React.MouseEvent, node: Node) => {
      onNodeSelect(node.id);
    },
    [onNodeSelect]
  );

  const handlePaneClick = useCallback(() => {
    setActiveConnection(null);
    onNodeSelect(null);
  }, [onNodeSelect]);

  const onDragOver = useCallback((event: React.DragEvent) => {
    event.preventDefault();
    event.dataTransfer.dropEffect = "move";
  }, []);

  const onDrop = useCallback(
    (event: React.DragEvent) => {
      event.preventDefault();
      const nodeType = event.dataTransfer.getData("application/ragshell-node");
      if (!nodeType) return;

      const rf = rfInstanceRef.current;
      let position: { x: number; y: number };
      if (rf) {
        // Convert viewport screen coordinates into React Flow canvas coordinates
        // (accounts for current pan offset and zoom level) and center the node header under the cursor.
        const flowPos = rf.screenToFlowPosition({
          x: event.clientX,
          y: event.clientY,
        });
        position = {
          x: flowPos.x - 110,
          y: flowPos.y - 20,
        };
      } else {
        const reactFlowBounds = event.currentTarget.getBoundingClientRect();
        position = {
          x: event.clientX - reactFlowBounds.left - 110,
          y: event.clientY - reactFlowBounds.top - 20,
        };
      }

      onDropNode(nodeType, position);
    },
    [onDropNode]
  );

  return (
    <div
      style={{ flex: 1, height: "100%", position: "relative" }}
      onDragOver={onDragOver}
      onDrop={onDrop}
    >
      <ConnectionPreviewContext.Provider value={previewContextValue}>
        <ReactFlow
          onInit={(instance) => {
            rfInstanceRef.current = instance;
          }}
          nodes={nodes}
          edges={styledEdges}
          onNodesChange={handleNodesChange}
          onEdgesChange={handleEdgesChange}
          onNodesDelete={onNodesDelete}
          onConnect={onConnect}
          onConnectStart={handleConnectStart}
          onConnectEnd={handleConnectEnd}
          onClickConnectStart={handleConnectStart}
          onClickConnectEnd={handleConnectEnd}
          onReconnect={onReconnect}
          nodeTypes={nodeTypes}
          isValidConnection={isValidConnection}
          connectionLineType={ConnectionLineType.Bezier}
          connectionLineStyle={connectionLineStyle}
          connectionRadius={28}
          connectOnClick={true}
          edgesFocusable={true}
          edgesReconnectable={true}
          onNodeClick={handleNodeClick}
          onPaneClick={handlePaneClick}
          deleteKeyCode={["Backspace", "Delete"]}
          fitView
        >
          {canvasBackground !== "plain" && (
            <Background
              variant={
                canvasBackground === "grid"
                  ? BackgroundVariant.Lines
                  : BackgroundVariant.Dots
              }
              gap={canvasBackground === "grid" ? 28 : 20}
              size={canvasBackground === "grid" ? 1 : 1.5}
              color="var(--border-subtle)"
              style={{ opacity: "var(--canvas-pattern-opacity, 1)" } as React.CSSProperties}
            />
          )}
          <Controls />
        </ReactFlow>
      </ConnectionPreviewContext.Provider>

      <div
        className="rs-canvas-hint"
        style={{
          borderColor: activeConnection ? getPortColor(activeConnection.portType) : undefined,
          color: activeConnection ? "var(--text-primary)" : undefined,
        }}
      >
        {activeConnection
          ? `Wiring ${activeConnection.portType ?? "port"} (${
              activeConnection.handleType === "source"
                ? "output -> select matching input"
                : "input -> select matching output"
            })`
          : "Drag or click ports to wire nodes • Click line + Delete/Backspace to remove"}
      </div>
    </div>
  );
});

Canvas.displayName = "Canvas";
