import type { FileDiff } from '../../../../../packages/domain/src';

export interface DiffTreeNode {
  name: string;
  path: string;
  children: DiffTreeNode[];
  file?: FileDiff;
}

export function buildDiffTree(files: FileDiff[]): DiffTreeNode[] {
  const roots: DiffTreeNode[] = [];
  for (const file of files) {
    const parts = file.path.replace(/\\/g, '/').split('/').filter(Boolean);
    let siblings = roots;
    let parentPath = '';
    for (let index = 0; index < parts.length; index += 1) {
      const name = parts[index];
      const currentPath = parentPath ? `${parentPath}/${name}` : name;
      let node = siblings.find(item => item.name === name);
      if (!node) { node = { name, path: currentPath, children: [] }; siblings.push(node); }
      if (index === parts.length - 1) node.file = file;
      else siblings = node.children;
      parentPath = currentPath;
    }
  }
  const sort = (nodes: DiffTreeNode[]) => {
    nodes.sort((a, b) => Number(!!a.file) - Number(!!b.file) || a.name.localeCompare(b.name));
    nodes.forEach(node => sort(node.children));
  };
  sort(roots);
  return roots;
}

export function diffStatusTone(status: string): string {
  const code = status.charAt(0).toUpperCase();
  return code === 'A' || code === '?' ? 'added' : code === 'D' ? 'deleted' : code === 'R' || code === 'C' ? 'renamed' : code === '!' ? 'warning' : 'modified';
}
