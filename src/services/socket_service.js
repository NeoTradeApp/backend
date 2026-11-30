const WebSocket = require("ws");
const WebSocketServer = WebSocket.WebSocketServer;
const { logger } = require("winston");
const { authService } = require("./authentication");
const { appEvents } = require("@events");
const { EVENT, WEB_SOCKET } = require("@constants");

const HEALTHCHECK_INTERVAL = 30000;

function SocketService() {
  // Map<userId, Set<WebSocket>>
  this.clients = new Map();

  this.start = (server) => {
    this.socketServer = new WebSocketServer({ server });

    this.socketServer.on("connection", (ws, req) => {
      ws.on("error", this.errorHandler);

      authenticateUser(req, (error, client) => {
        if (error) {
          ws.send("HTTP/1.1 401 Unauthorized\r\n\r\n");
          ws.terminate();
          // ws.close(1008, "Unauthorized");
          return;
        }

        const { userId } = client;

        ws.userId = userId;
        ws.isAlive = true;

        // Get existing connections or initialize a new Set
        let userSockets = this.clients.get(userId);

        if (!userSockets) {
          userSockets = new Set();
          this.clients.set(userId, userSockets);
        }

        // Register this connection
        userSockets.add(ws);

        logger.socket(
          "Client connected",
          userId,
          "Total connections:",
          userSockets.size
        );

        ws.on("message", async (rawData) => {
          try {
            const { type, data } = JSON.parse(rawData);

            if (type === "ping") {
              return ws.send(JSON.stringify({ type: "pong", data }));
            }

            appEvents.emit(
              EVENT.WEB_SOCKET.MESSAGE,
              userId,
              type,
              data
            );
          } catch (error) {
            logger.socket("Invalid WebSocket message:", error);
          }
        });

        ws.on("close", () => {
          this.removeClient(userId, ws);
        });

        ws.on("pong", () => {
          ws.isAlive = true;
        });
      });
    });

    this.socketServer.on("close", () => {
      this.healthCheck && clearInterval(this.healthCheck);
    });

    this.healthCheck = setInterval(() => {
      this.clients.forEach((sockets, userId) => {
        sockets.forEach((ws) => {
          if (ws.isAlive === false) {
            logger.socket("Client heartbeat timeout", userId);

            this.removeClient(userId, ws);
            return ws.terminate();
          }

          ws.isAlive = false;
          ws.ping();
        });
      });
    }, HEALTHCHECK_INTERVAL);
  };

  // Remove a specific socket without affecting other connections
  this.removeClient = (userId, ws) => {
    const userSockets = this.clients.get(userId);

    if (!userSockets) return;

    userSockets.delete(ws);

    if (userSockets.size === 0) {
      this.clients.delete(userId);
    }

    logger.socket(
      "Client disconnected",
      userId,
      "Remaining connections:",
      userSockets.size
    );
  };

  const authenticateUser = (req, callback) => {
    try {
      const cookie = req.headers.cookie || "";

      const cookies = cookie.split(";").map((_) => _.trim());

      const match =
        cookies.find((cookie) => /^auth-token=(.+)$/.test(cookie)) || "";

      const [, authToken] = match.split("=") || [];

      if (!authToken) {
        throw new Error("Authentication token missing");
      }

      const userId = authService.verifyToken(authToken);

      callback(null, { userId });
    } catch (error) {
      callback(error);
    }
  };

  this.disconnect = () => {
    this.healthCheck && clearInterval(this.healthCheck);

    if (!this.socketServer) return;

    this.clients.forEach((sockets) => {
      sockets.forEach((ws) => {
        ws.close(1001, "Server shutting down");
      });
    });

    this.clients.clear();

    this.socketServer.close();
    this.socketServer.removeAllListeners();

    this.socketServer = null;
  };

  this.isOpen = (client) =>
    client && client.readyState === WebSocket.OPEN;

  // Send to a single socket
  const sendToClient = (client, type, data) => {
    if (this.isOpen(client)) {
      client.send(JSON.stringify({ type, data }));
      return true;
    }

    return false;
  };

  // Send to every socket belonging to a user
  this.send = (userId, type, data) => {
    const userSockets = this.clients.get(userId);

    if (!userSockets) return false;

    userSockets.forEach((ws) => sendToClient(ws, type, data));
    return true;
  };

  // Broadcast to all connected sockets
  this.broadcast = (type, data) => {
    this.clients.forEach((sockets) => {
      sockets.forEach((ws) => sendToClient(ws, type, data));
    });
  };

  // Number of active connections for a user
  this.getConnectionCount = (userId) => {
    return this.clients.get(userId)?.size || 0;
  };

  // Total active connections
  this.getTotalConnectionCount = () => {
    let count = 0;

    this.clients.forEach((sockets) => {
      count += sockets.size;
    });

    return count;
  };

  this.errorHandler = (error) => {
    logger.socket("Error:", error);
  };

  // Application events

  appEvents.on(EVENT.REDIS.MARKET_FEED, (data) =>
    this.broadcast(WEB_SOCKET.MESSAGE_TYPE.MARKET_FEED, data)
  );

  appEvents.on(EVENT.APP.USER_SESSION.EXPIRED, (userId) => {
    this.send(
      userId,
      WEB_SOCKET.MESSAGE_TYPE.USER_SESSION.EXPIRED,
      { timestamp: performance.now() },
    );
  });

  appEvents.on(EVENT.REDIS.BACKTEST.UPDATE, (data) => {
    const { userId } = data;

    this.send(
      userId,
      WEB_SOCKET.MESSAGE_TYPE.BACKTEST.UPDATE,
      data
    );
  });

  appEvents.on(EVENT.REDIS.POSITION.UPDATE, (data) => {
    const { userId, position } = data;

    this.send(
      userId,
      WEB_SOCKET.MESSAGE_TYPE.POSITION.UPDATE(
        position.strategyId,
        position.id
      ),
      position
    );
  });

  appEvents.on(EVENT.REDIS.POSITION.NEW, (data) => {
    const { userId, position } = data;

    this.send(
      userId,
      WEB_SOCKET.MESSAGE_TYPE.POSITION.NEW(position.strategyId),
      position
    );
  });
}

module.exports = {
  socketService: new SocketService()
};
