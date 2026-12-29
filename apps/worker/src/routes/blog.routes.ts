import { Hono } from 'hono';
import { getPublishedPosts, getPostBySlug, getRecentPosts } from '../services/blog.service';
import { generateAIBlogContent } from '../services/ai-blog.service';
import { isAdminKey } from '../lib/admin-key';
import type { Env } from '../env';

const blog = new Hono<{ Bindings: Env }>();

// Manual AI blog generation trigger (admin only: Authorization: Bearer <JWT_SECRET>)
blog.post('/generate-ai', async (c) => {
  if (!isAdminKey(c.req.header('Authorization'), c.env.JWT_SECRET)) return c.json({ error: 'Unauthorized' }, 401);
  const count = await generateAIBlogContent(c.env);
  return c.json({ generated: count });
});

// Preview AI output without saving (admin only)
blog.post('/preview-ai', async (c) => {
  if (!isAdminKey(c.req.header('Authorization'), c.env.JWT_SECRET)) return c.json({ error: 'Unauthorized' }, 401);
  const { previewAIBlogContent } = await import('../services/ai-blog.service');
  const result = await previewAIBlogContent(c.env);
  return c.json(result);
});

// Paginated blog list
blog.get('/', async (c) => {
  const page = parseInt(c.req.query('page') || '1', 10);
  const limit = parseInt(c.req.query('limit') || '10', 10);
  const category = c.req.query('category') || undefined;

  const result = await getPublishedPosts(c.env, page, Math.min(limit, 20), category);
  return c.json(result);
});

// Recent posts
blog.get('/recent', async (c) => {
  const posts = await getRecentPosts(c.env, 5);
  return c.json(posts);
});

// Single post by slug
blog.get('/:slug', async (c) => {
  const slug = c.req.param('slug');
  const post = await getPostBySlug(c.env, slug);
  if (!post) return c.json({ error: 'Yazı bulunamadı' }, 404);
  return c.json(post);
});

export { blog as blogRoutes };
