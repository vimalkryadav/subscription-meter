import { Component, type ReactNode } from 'react';

/** Failed route bundles must not remove navigation or account controls. */
export default class RouteErrorBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  render() {
    if (!this.state.failed) return this.props.children;
    return (
      <section className="cu-panel card" role="alert" aria-labelledby="route-error-heading">
        <h1 id="route-error-heading">This page could not load</h1>
        <p className="cu-muted">
          Reload to get the latest version and try again. You can also open another page from the navigation.
        </p>
        <button className="cu-primary" onClick={() => location.reload()}>
          Reload page
        </button>
      </section>
    );
  }
}
