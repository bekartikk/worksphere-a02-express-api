import {
  createMilestone, createProject, getProject, listMilestones, listProjects,
  updateMilestone, updateProject
} from "../projects/service.js";
import { InputValidationError } from "../tasks/validation.js";
import { TaskManagementError } from "../tasks/authorization.js";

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
  response.status(503).json({ error: { code: "SERVICE_UNAVAILABLE", message: "Project management is temporarily unavailable." } });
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

export function createProjectsController({ pool }) {
  return {
    listProjects: endpoint(
      (request) => listProjects(pool, request.auth, request.params.organizationId, request.query),
      { body: (projects) => ({ projects }) }
    ),
    createProject: endpoint(
      (request) => createProject(pool, request.auth, request.params.organizationId, request.body),
      { status: 201, body: (project) => ({ project }) }
    ),
    getProject: endpoint(
      (request) => getProject(pool, request.auth, request.params.organizationId, request.params.projectId),
      { body: (project) => ({ project }) }
    ),
    updateProject: endpoint(
      (request) => updateProject(pool, request.auth, request.params.organizationId, request.params.projectId, request.body),
      { body: (project) => ({ project }) }
    ),
    listMilestones: endpoint(
      (request) => listMilestones(pool, request.auth, request.params.organizationId,
        request.params.projectId, request.query),
      { body: (milestones) => ({ milestones }) }
    ),
    createMilestone: endpoint(
      (request) => createMilestone(pool, request.auth, request.params.organizationId,
        request.params.projectId, request.body),
      { status: 201, body: (milestone) => ({ milestone }) }
    ),
    updateMilestone: endpoint(
      (request) => updateMilestone(pool, request.auth, request.params.organizationId,
        request.params.projectId, request.params.milestoneId, request.body),
      { body: (milestone) => ({ milestone }) }
    )
  };
}
