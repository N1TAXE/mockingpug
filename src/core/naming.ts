/** `blogpost` -> `Blogpost`, `blog-post`/`blog_post` -> `BlogPost`: one type name per table across generated TS, OpenAPI and GraphQL. */
export function pascalCase(entityName: string): string {
  return entityName
    .split(/[-_]/)
    .filter(Boolean)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join('');
}
