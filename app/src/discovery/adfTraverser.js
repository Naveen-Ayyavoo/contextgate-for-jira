export const MAX_ADF_DEPTH = 64;

/**
 * Recursively extracts link URLs from Jira Atlassian Document Format (ADF) nodes
 * with provenance labels and explicit depth-truncation reporting (G12).
 */
export function extractLinksFromAdfWithMeta(adfNode, sourceLabel = 'description') {
  const links = [];
  let truncated = false;

  function walk(node, depth) {
    if (!node || typeof node !== 'object') {
      return;
    }

    if (depth > MAX_ADF_DEPTH) {
      truncated = true;
      return;
    }

    if (
      (node.type === 'inlineCard' ||
        node.type === 'blockCard' ||
        node.type === 'embedCard') &&
      typeof node.attrs?.url === 'string' &&
      node.attrs.url.trim().length > 0
    ) {
      links.push({
        source: `${sourceLabel}:${node.type}`,
        url: node.attrs.url.trim()
      });
    }

    if (node.type === 'text' && Array.isArray(node.marks)) {
      for (const mark of node.marks) {
        if (
          mark &&
          mark.type === 'link' &&
          typeof mark.attrs?.href === 'string' &&
          mark.attrs.href.trim().length > 0
        ) {
          links.push({
            source: `${sourceLabel}:linkMark`,
            url: mark.attrs.href.trim()
          });
        }
      }
    }

    if (Array.isArray(node.content)) {
      for (const child of node.content) {
        walk(child, depth + 1);
      }
    }
  }

  walk(adfNode, 0);
  return { links, truncated };
}

export function extractLinksFromAdf(adfNode, sourceLabel = 'description') {
  return extractLinksFromAdfWithMeta(adfNode, sourceLabel).links;
}
