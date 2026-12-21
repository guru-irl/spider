export default function(pi) {
  pi.on("session_start", (_event, ctx) => {
    const message = "Spider is paused for deployment __SPIDER_DEPLOY_RUN__.";
    if (ctx.hasUI) ctx.ui.notify(message, "warning");
    else process.stderr.write(message + "\n");
  });
}
