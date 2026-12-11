import {useEffect, useState} from 'react';
import {Tabs} from '@heroui/react';
import {CodeBlock} from '@heroui-pro/react/code-block';
import styles from '../demos/DemoSurface.module.css';
import './article-components.css';

interface Command {
  label: string;
  code: string;
}

export default function CommandTabs({commands, label}: {commands: Command[]; label: string}) {
  const [ready, setReady] = useState(false);
  useEffect(() => setReady(true), []);

  return <div className={`${styles.surface} my-4 min-w-0`} data-book-island data-article-command-tabs>
    {ready ? <Tabs defaultSelectedKey={commands[0].label} variant="secondary" className="min-w-0">
      <Tabs.ListContainer>
        <Tabs.List aria-label={label}>
          {commands.map(({label}) => <Tabs.Tab key={label} id={label}>{label}<Tabs.Indicator /></Tabs.Tab>)}
        </Tabs.List>
      </Tabs.ListContainer>
      {commands.map(({label, code}) => <Tabs.Panel key={label} id={label} className="min-w-0">
        <CodeBlock>
          <CodeBlock.Header data-pagefind-ignore>
            <span className="text-xs text-muted">{label}</span>
            <CodeBlock.CopyButton code={code} aria-label={`复制 ${label} 命令`} />
          </CodeBlock.Header>
          <CodeBlock.Code code={code} language="bash" theme="github-light" darkTheme="github-dark" />
        </CodeBlock>
      </Tabs.Panel>)}
    </Tabs> : <pre><code>{commands[0].code}</code></pre>}
  </div>;
}
