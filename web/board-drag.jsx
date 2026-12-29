import React, { useCallback, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import {
  DndContext, DragOverlay, KeyboardSensor, MouseSensor, TouchSensor,
  pointerWithin, rectIntersection, useDraggable, useDroppable, useSensor, useSensors,
} from '@dnd-kit/core'
import { Icon } from './workbench.jsx'
import './board-drag.css'

const completionLabels = { open: '待处理', done: '已完成' }

function keyboardTarget(event, { currentCoordinates, context }) {
  if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(event.code)) return undefined
  const stage = context.active?.data.current?.stage
  const target = stage === 'open' ? 'done' : 'open'
  const rects = ['lane-' + target, 'switch-' + target].map(id => context.droppableRects.get(id))
  const destination = rects.find(rect => rect?.width && rect?.height)
  const source = context.collisionRect
  if (!destination || !source) return undefined
  return {
    x: currentCoordinates.x + destination.left + (destination.width - source.width) / 2 - source.left,
    y: currentCoordinates.y + destination.top + (destination.height - source.height) / 2 - source.top,
  }
}

const collisionDetection = args => args.pointerCoordinates ? pointerWithin(args) : rectIntersection(args)
const transformCss = ({ x, y, scaleX, scaleY }) => `translate3d(${x}px, ${y}px, 0) scale(${scaleX}, ${scaleY})`

function useCompletionDrop(stage, type, disabled) {
  const { active, isOver, setNodeRef } = useDroppable({
    id: `${type}-${stage}`,
    disabled: disabled || !completionLabels[stage],
    data: { stage },
  })
  return { setNodeRef, isTarget: isOver && active?.data.current?.stage !== stage }
}

export function BoardDropLane({ stage, disabled, ...props }) {
  const { setNodeRef, isTarget } = useCompletionDrop(stage, 'lane', disabled)
  return <section {...props} ref={setNodeRef} data-drop-active={isTarget ? '' : undefined} />
}

export function BoardLaneSwitch({ stage, disabled, ...props }) {
  const { setNodeRef, isTarget } = useCompletionDrop(stage, 'switch', disabled)
  return <button {...props} ref={setNodeRef} data-drop-active={isTarget ? '' : undefined} />
}

export function BoardDraggableCard({ entry, stage, movable, moveBusy, cardRef, cardTitle, children, ...props }) {
  const { attributes, listeners, setNodeRef, setActivatorNodeRef, isDragging } = useDraggable({
    id: entry.id,
    disabled: !movable || moveBusy,
    data: { item: entry, stage, title: cardTitle, content: children, messageId: props['data-id'] },
  })

  const register = useCallback(node => {
    setNodeRef(node)
    cardRef(node)
  }, [setNodeRef, cardRef])

  return <>
    <button {...props} ref={register} onMouseDown={listeners?.onMouseDown}
      data-drag-source={isDragging ? '' : undefined} data-can-drag={movable && !moveBusy ? '' : undefined}>
      {children}
    </button>
    {movable && <button {...attributes} {...listeners} ref={setActivatorNodeRef}
      type="button" className="board-drag-handle" data-testid="board-drag-handle"
      aria-label={`拖动 ${cardTitle}`} title="拖动待办" disabled={moveBusy}>
      <Icon name="grip" />
    </button>}
  </>
}

export function BoardDragContext({ children, onMove, disabled = false }) {
  const [lifted, setLifted] = useState(null)
  const landed = useRef(false)
  const sensors = useSensors(
    useSensor(MouseSensor, { activationConstraint: { distance: 6 } }),
    useSensor(TouchSensor, { activationConstraint: { delay: 150, tolerance: 8 } }),
    useSensor(KeyboardSensor, { coordinateGetter: keyboardTarget }),
  )

  function destination(active, over) {
    const stage = over?.data.current?.stage
    return completionLabels[stage] && stage !== active.data.current?.stage ? stage : ''
  }

  function finish({ active, over, activatorEvent }) {
    const target = destination(active, over)
    const item = active.data.current?.item
    landed.current = Boolean(item && target)
    setLifted(null)
    if (!item || !target || disabled) return
    const keyboard = activatorEvent instanceof KeyboardEvent || /^key(?:down|up)$/u.test(activatorEvent?.type || '')
    const origin = document.activeElement
    void Promise.resolve(onMove(item, target)).then(moved => {
      if (!moved || !keyboard) return
      requestAnimationFrame(() => requestAnimationFrame(() => {
        if (document.activeElement !== origin && document.activeElement !== document.body) return
        const card = document.querySelector(`.board-card[data-id="${CSS.escape(item.messageId)}"]`)
        card?.parentElement?.querySelector('.board-drag-handle')?.focus({ preventScroll: true })
      }))
    })
  }

  const dropAnimation = {
    duration: 190,
    easing: 'cubic-bezier(0.18, 0.86, 0.26, 1)',
    keyframes({ transform }) {
      const start = transformCss(transform.initial)
      return landed.current
        ? [{ transform: start, opacity: 1 }, { transform: start, opacity: 0 }]
        : [{ transform: start }, { transform: transformCss(transform.final) }]
    },
  }
  const motion = document.documentElement.dataset.workbenchMotion !== 'off'
    && !window.matchMedia?.('(prefers-reduced-motion: reduce)').matches

  return <DndContext sensors={sensors} collisionDetection={collisionDetection}
    onDragStart={({ active }) => { landed.current = false; setLifted(active.data.current) }}
    onDragCancel={() => { landed.current = false; setLifted(null) }}
    onDragEnd={finish}
    accessibility={{
      screenReaderInstructions: { draggable: '按空格提起待办，方向键移动到另一列，按空格放下，按 Escape 取消。' },
      announcements: {
        onDragStart: ({ active }) => `已提起 ${active.data.current?.title || '待办'}。`,
        onDragOver: ({ active, over }) => {
          const target = destination(active, over)
          return target ? `当前落点为${completionLabels[target]}。` : '当前位置没有可用落点。'
        },
        onDragEnd: ({ active, over }) => {
          const target = destination(active, over)
          return target ? `已放到${completionLabels[target]}，正在更新状态。` : '已返回原列。'
        },
        onDragCancel: () => '已取消移动。',
      },
    }}>
    {children({ dragged: lifted })}
    {createPortal(
      <DragOverlay style={{ pointerEvents: 'none' }} zIndex={9} dropAnimation={motion ? dropAnimation : null}>
        {lifted && <div className="board-card board-drag-overlay" data-board-drag-overlay aria-hidden="true">
          {lifted.content}
        </div>}
      </DragOverlay>,
      document.body,
    )}
  </DndContext>
}
