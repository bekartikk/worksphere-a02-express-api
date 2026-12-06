import {
  addTaskComment, createTask, getTask, listTaskActivity, listTaskComments,
  listTasks, updateTask
} from "../tasks/service.js";
import { InputValidationError } from "../tasks/validation.js";
import { TaskManagementError } from "../tasks/authorization.js";
import { publishTaskMutationEvents } from "../realtime/broker.js";

function respondError(response, error) {
  if (error instanceof InputValidationError) {
    response.status(400).json({ error: { code: "INVALID_REQUEST", message: "Request data is invalid." } });
    return;
  }
  if (error instanceof TaskManagementError) {
    const body = { error: { code: error.code, message: error.message } };
    if (error.code === "TASK_VERSION_CONFLICT") body.error.currentVersion = error.currentVersion;
    response.status(error.status).json(body);
    return;
  }
  response.status(503).json({ error: { code: "SERVICE_UNAVAILABLE", message: "Task management is temporarily unavailable." } });
}

function endpoint(operation, projection) {
  return async (request, response) => {
    try {
      const result = await operation(request);
      response.status(projection.status ?? 200).json(projection.body(result));
    } catch (error) {
      respondError(response, error);
    }
  };
}

export function createTasksController({ pool, realtimeBroker } = {}) {
  const emitMutation = (mutation) => publishTaskMutationEvents(realtimeBroker, mutation);

  return {
    listTasks: endpoint(
      (request) => listTasks(pool, request.auth, request.params.organizationId,
        request.params.projectId, request.query),
      { body: (tasks) => ({ tasks }) }
    ),
    createTask: endpoint(
      (request) => createTask(pool, request.auth, request.params.organizationId,
        request.params.projectId, request.body, { onCommitted: emitMutation }),
      { status: 201, body: (task) => ({ task }) }
    ),
    getTask: endpoint(
      (request) => getTask(pool, request.auth, request.params.organizationId, request.params.taskId),
      { body: (task) => ({ task }) }
    ),
    updateTask: endpoint(
      (request) => updateTask(pool, request.auth, request.params.organizationId,
        request.params.taskId, request.body, { onCommitted: emitMutation }),
      { body: (task) => ({ task }) }
    ),
    listTaskComments: endpoint(
      (request) => listTaskComments(pool, request.auth, request.params.organizationId,
        request.params.taskId, request.query),
      { body: ({ items: comments, nextCursor }) => ({ comments, nextCursor }) }
    ),
    addTaskComment: endpoint(
      (request) => addTaskComment(pool, request.auth, request.params.organizationId,
        request.params.taskId, request.body, {
          onCommitted: ({ organizationId, projectId, taskVersion, comment }) => {
            realtimeBroker?.publish({
              organizationId,
              projectId,
              taskId: comment.taskId,
              actorUserId: comment.authorUserId,
              eventType: "task.comment_added",
              taskVersion,
              idempotencyKey: `task:${comment.taskId}:comment:${comment.id}`,
              summary: { commentId: comment.id }
            });
          }
        }),
      { status: 201, body: (comment) => ({ comment }) }
    ),
    listTaskActivity: endpoint(
      (request) => listTaskActivity(pool, request.auth, request.params.organizationId,
        request.params.taskId, request.query),
      { body: ({ items: activity, nextCursor }) => ({ activity, nextCursor }) }
    )
  };
}
