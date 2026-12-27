<?php

namespace App\Infrastructure\Gateway;

use App\Http\Controllers\Controller;
use Illuminate\Http\Request;
use Symfony\Component\HttpFoundation\Response;

final class GatewayProxyController extends Controller
{
    public function __construct(
        private readonly GatewayProxy $proxy,
    ) {}

    /**
     * Proxy /api/v1/{prefix}/{path} to the registered microservice.
     */
    public function __invoke(Request $request): Response
    {
        $service = (string) $request->route('service');

        // Read by name: as an argument, an absent {path} would be filled with the "service" route default.
        return $this->proxy->forward($service, (string) $request->route('path'), $request);
    }
}
