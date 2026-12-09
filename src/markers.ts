/** Hidden in the report issue's body, so later runs find the issue they wrote. */
export const REPORT_MARKER = "<!-- ciflakes-report -->";

/** Hidden in the pull request comment, one per watched workflow, so later runs edit it. */
export const annotateMarker = (workflowId: number) => `<!-- ciflakes-annotate:${workflowId} -->`;
