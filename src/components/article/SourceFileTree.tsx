import {FileTree} from '@heroui-pro/react';
import styles from '../demos/DemoSurface.module.css';
import './article-components.css';

interface SourceGroup {
  path: string;
  files: {name: string; href: string}[];
}

export default function SourceFileTree({groups, label}: {groups: SourceGroup[]; label: string}) {
  return <div className={`${styles.surface} my-4 min-w-0 rounded-xl border border-separator bg-surface p-2`} data-book-island data-article-file-tree>
    <FileTree aria-label={label} defaultExpandedKeys={[groups[0].path]} className="min-w-0">
      {groups.map(({path, files}) => <FileTree.Item key={path} id={path} textValue={path} title={path}>
        {files.map(({name, href}) => <FileTree.Item key={href} id={href} href={href} textValue={name} title={name} />)}
      </FileTree.Item>)}
    </FileTree>
  </div>;
}
