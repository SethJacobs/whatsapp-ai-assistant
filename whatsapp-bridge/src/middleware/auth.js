// Bearer-token auth. Set BRIDGE_API_TOKEN in the environment.
// If unset, requests are refused (fail closed) except /bridge/health.
module.exports = (req, res, next) => {
    if (req.path === '/bridge/health') return next();
    const token = process.env.BRIDGE_API_TOKEN;
    if (!token) {
        return res.status(503).json({ error: 'BRIDGE_API_TOKEN not configured' });
    }
    const header = req.get('authorization') || '';
    if (header !== `Bearer ${token}`) {
        return res.status(401).json({ error: 'Unauthorized' });
    }
    next();
};
