import { Component, memo } from "react";
import Markdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";

// Never forward URLs or image sources to the DOM. Keep repository references copyable.
const components: Components = {
  a({ children, href }) {
    const path = href && !/^(?:[/#?]|\.\.\/)|[:?\\]|\/\.\.\//.test(href) && href !== children;
    return (
      <>
        {children}
        {path && (
          <>
            {" "}
            (<code>{href}</code>)
          </>
        )}
      </>
    );
  },
  img: ({ alt }) => <>{alt}</>,
  input: ({ checked }) => <>{checked ? "☑" : "☐"}</>,
  table: ({ children }) => (
    <div className="answer-table">
      <table>{children}</table>
    </div>
  ),
};

class Answer extends Component<{ text: string }> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  render() {
    return this.state.failed ? (
      <span style={{ whiteSpace: "pre-wrap" }}>{this.props.text}</span>
    ) : (
      <Markdown skipHtml remarkPlugins={[remarkGfm]} components={components}>
        {this.props.text}
      </Markdown>
    );
  }
}

export const AnswerMarkdown = memo(function AnswerMarkdown({ text }: { text: string }) {
  return (
    <div className="answer-markdown">
      <Answer key={text} text={text} />
    </div>
  );
});
