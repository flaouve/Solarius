import { Group, Panel, Separator } from 'react-resizable-panels';
import { type SplitNode, useWorkspaceStore } from '../../stores/workspaceStore';
import { TerminalPane } from './TerminalPane';

export interface SplitPaneNodeProps {
  tabId: string;
  node: SplitNode;
  activePaneId: string;
  isTabVisible?: boolean;
}

/** Recursive binary-tree split-pane renderer using react-resizable-panels v4. */
export function SplitPaneNode({ tabId, node, activePaneId, isTabVisible = true }: SplitPaneNodeProps) {
  const setActivePane = useWorkspaceStore((state) => state.setActivePane);

  if (node.type === 'leaf') {
    return (
      <TerminalPane
        tabId={tabId}
        pane={node}
        isActive={node.paneId === activePaneId}
        isTabVisible={isTabVisible}
        onFocus={() => setActivePane(tabId, node.paneId)}
      />
    );
  }

  return (
    <Group orientation={node.direction} className="h-full w-full">
      <Panel id={`${node.id}-first`} defaultSize="50%" minSize="15%" className="h-full w-full overflow-hidden">
        <SplitPaneNode tabId={tabId} node={node.first} activePaneId={activePaneId} isTabVisible={isTabVisible} />
      </Panel>
      <Separator
        className={
          node.direction === 'horizontal'
            ? 'w-1 bg-[var(--border-color)] transition-colors hover:bg-[var(--accent)] cursor-col-resize'
            : 'h-1 bg-[var(--border-color)] transition-colors hover:bg-[var(--accent)] cursor-row-resize'
        }
      />
      <Panel id={`${node.id}-second`} defaultSize="50%" minSize="15%" className="h-full w-full overflow-hidden">
        <SplitPaneNode tabId={tabId} node={node.second} activePaneId={activePaneId} isTabVisible={isTabVisible} />
      </Panel>
    </Group>
  );
}
