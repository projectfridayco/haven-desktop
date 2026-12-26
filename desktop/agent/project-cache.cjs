// Watch-folder sync returns project summaries. Keep the full project fields
// obtained from the project endpoint while accepting the current project list.
function mergeProjectSummaries(summaries, cached) {
  const byId = new Map((Array.isArray(cached) ? cached : []).map(project => [project.id, project]));
  return summaries.filter(project => project && typeof project.id === "string" && typeof project.name === "string")
    .map(project => ({ ...byId.get(project.id), ...project }));
}

module.exports = { mergeProjectSummaries };
