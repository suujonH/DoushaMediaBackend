# jellyfin-web is taken from the official image so the Jellyfin mobile apps (which load their UI from the server) work.
ARG JELLYFIN_IMAGE=jellyfin/jellyfin:10.11.0

FROM mcr.microsoft.com/dotnet/sdk:10.0 AS build
WORKDIR /src
COPY src/DoushaMediaBackend/DoushaMediaBackend.csproj src/DoushaMediaBackend/
RUN dotnet restore src/DoushaMediaBackend/DoushaMediaBackend.csproj
COPY src/ src/
RUN dotnet publish src/DoushaMediaBackend -c Release -o /app --no-restore

FROM ${JELLYFIN_IMAGE} AS web

FROM mcr.microsoft.com/dotnet/aspnet:10.0
WORKDIR /app
COPY --from=build /app .
COPY --from=web /jellyfin/jellyfin-web ./jellyfin-web
RUN mkdir -p /data && chown app:app /data
USER app
ENV ASPNETCORE_URLS=http://+:8096 \
    Dousha__DataDir=/data
VOLUME /data
EXPOSE 8096
ENTRYPOINT ["dotnet", "DoushaMediaBackend.dll"]
