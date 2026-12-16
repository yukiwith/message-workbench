// All callers first resolve an active workspace member using current membership data.
export const readableItemMessage = "(m.owner_user_id = ? OR m.visibility = 'workspace')"
export const openTodoDueInRange = "i.kind = 'todo' AND i.completion_state = 'open' AND i.due_at >= ? AND i.due_at < ?"
