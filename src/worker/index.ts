import { Hono } from "hono";
import { cors } from "hono/cors";
import { zValidator } from "@hono/zod-validator";
import { 
  authMiddleware, 
  getOAuthRedirectUrl, 
  exchangeCodeForSessionToken,
  deleteSession,
  MOCHA_SESSION_TOKEN_COOKIE_NAME 
} from "@getmocha/users-service/backend";
import { getCookie, setCookie } from "hono/cookie";
// For demo purposes, we'll use a mock image generation service
// In production, integrate with Google Imagen API using proper authentication
import { GenerationRequestSchema, calculateCreditCost } from "@/shared/types";

const app = new Hono<{ Bindings: Env }>();

app.use("*", cors({
  origin: "*",
  allowMethods: ["GET", "POST", "PUT", "DELETE", "OPTIONS"],
  allowHeaders: ["Content-Type", "Authorization"],
  credentials: true,
}));

// Auth endpoints
app.get('/api/oauth/google/redirect_url', async (c) => {
  const redirectUrl = await getOAuthRedirectUrl('google', {
    apiUrl: c.env.MOCHA_USERS_SERVICE_API_URL,
    apiKey: c.env.MOCHA_USERS_SERVICE_API_KEY,
  });

  return c.json({ redirectUrl }, 200);
});

app.post("/api/sessions", async (c) => {
  const body = await c.req.json();

  if (!body.code) {
    return c.json({ error: "No authorization code provided" }, 400);
  }

  try {
    const sessionToken = await exchangeCodeForSessionToken(body.code, {
      apiUrl: c.env.MOCHA_USERS_SERVICE_API_URL,
      apiKey: c.env.MOCHA_USERS_SERVICE_API_KEY,
    });

    setCookie(c, MOCHA_SESSION_TOKEN_COOKIE_NAME, sessionToken, {
      httpOnly: true,
      path: "/",
      sameSite: "none",
      secure: true,
      maxAge: 60 * 24 * 60 * 60, // 60 days
    });

    return c.json({ success: true }, 200);
  } catch (error) {
    // Log error (console not available in worker)
    return c.json({ error: "Failed to exchange code for session" }, 500);
  }
});

app.get("/api/users/me", authMiddleware, async (c) => {
  const user = c.get("user");
  if (!user) {
    return c.json({ error: "User not authenticated" }, 401);
  }
  
  // Ensure user exists in our database
  const { results } = await c.env.DB.prepare(
    "SELECT * FROM users WHERE id = ?"
  ).bind(user.id).all();

  if (results.length === 0) {
    // Create user in our database
    await c.env.DB.prepare(
      `INSERT INTO users (id, email, name, picture, wallet_balance, created_at, updated_at) 
       VALUES (?, ?, ?, ?, 0, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`
    ).bind(
      user.id,
      user.email,
      user.google_user_data.name || null,
      user.google_user_data.picture || null
    ).run();
  }

  // Get user stats from our database
  const { results: userStats } = await c.env.DB.prepare(
    "SELECT * FROM users WHERE id = ?"
  ).bind(user.id).all();

  const userStat = userStats[0] as any;

  return c.json({
    id: user.id,
    email: user.email,
    name: userStat.name,
    picture: userStat.picture,
    walletBalance: userStat.wallet_balance,
    autoRechargeEnabled: userStat.auto_recharge_enabled,
    autoRechargeThreshold: userStat.auto_recharge_threshold,
    autoRechargeAmount: userStat.auto_recharge_amount,
  });
});

app.get('/api/logout', async (c) => {
  const sessionToken = getCookie(c, MOCHA_SESSION_TOKEN_COOKIE_NAME);

  if (typeof sessionToken === 'string') {
    await deleteSession(sessionToken, {
      apiUrl: c.env.MOCHA_USERS_SERVICE_API_URL,
      apiKey: c.env.MOCHA_USERS_SERVICE_API_KEY,
    });
  }

  setCookie(c, MOCHA_SESSION_TOKEN_COOKIE_NAME, '', {
    httpOnly: true,
    path: '/',
    sameSite: 'none',
    secure: true,
    maxAge: 0,
  });

  return c.json({ success: true }, 200);
});

// Image generation endpoint
app.post('/api/generate', authMiddleware, zValidator('json', GenerationRequestSchema), async (c) => {
  const user = c.get("user");
  if (!user) {
    return c.json({ error: "User not authenticated" }, 401);
  }
  
  const { prompt, resolution, generationType, productImages } = c.req.valid('json');

  try {
    // Calculate credit cost
    const creditCost = calculateCreditCost(resolution, productImages.length);
    const rupeesCost = creditCost * 25;

    // Check user's wallet balance
    const { results } = await c.env.DB.prepare(
      "SELECT wallet_balance FROM users WHERE id = ?"
    ).bind(user.id).all();

    const currentBalance = (results[0] as any)?.wallet_balance || 0;

    if (currentBalance < rupeesCost) {
      return c.json({ 
        error: "Insufficient wallet balance", 
        required: rupeesCost, 
        current: currentBalance 
      }, 400);
    }

    // Enhance the prompt for product photography
    const enhancedPrompt = enhanceProductPrompt(prompt, generationType, resolution);

    // For demo purposes, generate a placeholder image
    // In production, replace this with actual Google Imagen API integration
    const imageUrl = await generatePlaceholderImage(enhancedPrompt, resolution);
    const generationId = `img_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;

    // Deduct credits from user's wallet
    const newBalance = currentBalance - rupeesCost;
    
    await c.env.DB.prepare(
      "UPDATE users SET wallet_balance = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?"
    ).bind(newBalance, user.id).run();

    // Log wallet transaction
    await c.env.DB.prepare(
      `INSERT INTO wallet_transactions (user_id, type, amount, credits_added, balance_after, description, created_at, updated_at)
       VALUES (?, 'deduct', ?, 0, ?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`
    ).bind(
      user.id,
      rupeesCost,
      newBalance,
      `Image generation - ${resolution} - ${creditCost} credits`
    ).run();

    // Log credit usage
    await c.env.DB.prepare(
      `INSERT INTO credit_usage (user_id, generation_id, credits_consumed, generation_type, resolution, prompt, image_url, cost_in_rupees, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`
    ).bind(
      user.id,
      generationId,
      creditCost,
      generationType,
      resolution,
      prompt,
      imageUrl,
      rupeesCost
    ).run();

    // Save generated image
    await c.env.DB.prepare(
      `INSERT INTO generated_images (id, user_id, original_prompt, enhanced_prompt, image_url, resolution, generation_type, credits_used, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`
    ).bind(
      generationId,
      user.id,
      prompt,
      enhancedPrompt,
      imageUrl,
      resolution,
      generationType,
      creditCost
    ).run();

    return c.json({
      id: generationId,
      imageUrl,
      creditsUsed: creditCost,
      newBalance,
      enhancedPrompt
    });

  } catch (error) {
    return c.json({ 
      error: error instanceof Error ? error.message : "Failed to generate image" 
    }, 500);
  }
});

// Get user's generated images
app.get('/api/images', authMiddleware, async (c) => {
  const user = c.get("user");
  if (!user) {
    return c.json({ error: "User not authenticated" }, 401);
  }
  
  const { results } = await c.env.DB.prepare(
    "SELECT * FROM generated_images WHERE user_id = ? ORDER BY created_at DESC LIMIT 50"
  ).bind(user.id).all();

  return c.json(results);
});

// Get user's wallet transactions
app.get('/api/wallet/transactions', authMiddleware, async (c) => {
  const user = c.get("user");
  if (!user) {
    return c.json({ error: "User not authenticated" }, 401);
  }
  
  const { results } = await c.env.DB.prepare(
    "SELECT * FROM wallet_transactions WHERE user_id = ? ORDER BY created_at DESC LIMIT 20"
  ).bind(user.id).all();

  return c.json(results);
});

// Add credits (for demo purposes - in production this would integrate with payment gateway)
app.post('/api/wallet/topup', authMiddleware, async (c) => {
  const user = c.get("user");
  if (!user) {
    return c.json({ error: "User not authenticated" }, 401);
  }
  
  const { amount } = await c.req.json();
  
  if (!amount || amount <= 0) {
    return c.json({ error: "Invalid amount" }, 400);
  }

  const credits = Math.floor(amount / 25); // 25 rupees per credit

  // Get current balance
  const { results } = await c.env.DB.prepare(
    "SELECT wallet_balance FROM users WHERE id = ?"
  ).bind(user.id).all();

  const currentBalance = (results[0] as any)?.wallet_balance || 0;
  const newBalance = currentBalance + amount;

  // Update user balance
  await c.env.DB.prepare(
    "UPDATE users SET wallet_balance = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?"
  ).bind(newBalance, user.id).run();

  // Log transaction
  await c.env.DB.prepare(
    `INSERT INTO wallet_transactions (user_id, type, amount, credits_added, balance_after, description, created_at, updated_at)
     VALUES (?, 'topup', ?, ?, ?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`
  ).bind(
    user.id,
    amount,
    credits,
    newBalance,
    `Wallet top-up - ${credits} credits`
  ).run();

  return c.json({ 
    success: true, 
    newBalance, 
    creditsAdded: credits 
  });
});

function enhanceProductPrompt(basePrompt: string, generationType: string, resolution: string): string {
  let enhancement = "";

  switch (generationType) {
    case 'lifestyle':
      enhancement = "Professional lifestyle product photography, natural lighting, real-world setting, ";
      break;
    case 'studio':
      enhancement = "Professional studio product photography, clean background, perfect lighting, commercial quality, ";
      break;
    case 'seasonal':
      enhancement = "Seasonal themed product photography, atmospheric lighting, contextual elements, ";
      break;
    case 'ecommerce':
      enhancement = "E-commerce product photography, clean white background, sharp focus, high detail, ";
      break;
    default:
      enhancement = "Professional product photography, high quality, detailed, ";
  }

  const qualityEnhancement = resolution.includes('4K') || resolution.includes('2560') 
    ? "ultra high resolution, 8K quality, extremely detailed, " 
    : "high resolution, sharp focus, detailed, ";

  return `${enhancement}${qualityEnhancement}${basePrompt}, professional commercial photography, perfect composition, award-winning photography`;
}



// Generate placeholder image for demo purposes
// In production, this would call Google Imagen API with the enhanced prompt
async function generatePlaceholderImage(_prompt: string, resolution: string): Promise<string> {
  // For demo, return a placeholder image service URL
  const [width, height] = resolution.split('x');
  const placeholderUrl = `https://picsum.photos/${width}/${height}?random=${Date.now()}`;
  
  return placeholderUrl;
}

export default app;
